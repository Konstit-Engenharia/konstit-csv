#include "parallel_deflate.hpp"

#include "zlib_compat.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstring>
#include <deque>
#include <future>
#include <limits>
#include <numeric>
#include <span>
#include <stdexcept>
#include <thread>
#include <unistd.h>
#include <vector>

#ifdef __APPLE__
#include <pthread.h>
#endif

#if defined(__aarch64__)
#include <arm_neon.h>
#else
#include <immintrin.h>
#endif

#include <core/FasterVector.hpp>
#include <core/ThreadPool.hpp>
#include <rapidgzip/blockfinder/DynamicHuffman.hpp>
#include <rapidgzip/blockfinder/Uncompressed.hpp>

namespace csv_native {
namespace {

constexpr size_t bits_per_byte = 8;
constexpr size_t window_size = 32 * 1024;
constexpr size_t input_size = 128 * 1024;
constexpr size_t chunk_bytes = 1024 * 1024;
constexpr size_t chunk_bits = chunk_bytes * bits_per_byte;
constexpr size_t max_chunk_output = 40 * 1024 * 1024;

unsigned inflate_worker_count() {
  static const unsigned available = std::thread::hardware_concurrency();
  return available < 4 ? 0 : std::min(6U, available - 2);
}

// Clones read a bounded file range without moving the sequential inflater's file cursor.
class deflate_file_range final : public rapidgzip::FileReader {
public:
  deflate_file_range(int fd, uint64_t start, size_t size) : fd_(fd), start_(start), size_(size) {}

  void close() override { closed_ = true; }
  bool closed() const override { return closed_; }
  bool eof() const override { return position_ == size_; }
  bool fail() const override { return false; }
  int fileno() const override { throw std::logic_error("DEFLATE range has no independent file descriptor"); }
  bool seekable() const override { return true; }
  std::optional<size_t> size() const override { return size_; }
  size_t tell() const override { return position_; }
  void clearerr() override {}

  size_t read(char* buffer, size_t requested) override {
    if (closed_) {
      throw rapidgzip::ReaderClosed();
    }
    const size_t length = std::min(requested, size_ - position_);
    if (length == 0 || buffer == nullptr) {
      position_ += length;
      return length;
    }
    ssize_t count;
    do {
      count = ::pread(fd_, buffer, length, static_cast<off_t>(start_ + position_));
    } while (count < 0 && errno == EINTR);
    if (count <= 0) {
      throw std::runtime_error("failed to read DEFLATE range");
    }
    position_ += static_cast<size_t>(count);
    return static_cast<size_t>(count);
  }

  size_t seek(long long offset, int origin) override {
    if (closed_) {
      throw rapidgzip::ReaderClosed();
    }
    position_ = effectiveOffset(offset, origin);
    return position_;
  }

protected:
  rapidgzip::UniqueFileReader cloneRaw() const override {
    return std::make_unique<deflate_file_range>(fd_, start_, size_);
  }

private:
  int fd_;
  uint64_t start_;
  size_t size_;
  size_t position_ = 0;
  bool closed_ = false;
};

struct inflate_stream {
  csv_zlib_stream stream{};

  inflate_stream() {
    if (CSV_ZLIB(inflateInit2)(&stream, -MAX_WBITS) != Z_OK) {
      throw std::runtime_error("failed to initialize raw DEFLATE decoder");
    }
  }
  ~inflate_stream() { CSV_ZLIB(inflateEnd)(&stream); }
  inflate_stream(const inflate_stream&) = delete;
  inflate_stream& operator=(const inflate_stream&) = delete;
};

struct decode_buffers {
  std::array<uint8_t, input_size> input;
  std::array<uint8_t, input_size> first;
  std::array<uint8_t, input_size> second;
};

// Equal pairs are literal bytes. Each of the 32,768 history positions has a unique unequal pair.
constexpr auto probe_dictionaries = [] {
  std::array<std::array<uint8_t, window_size>, 2> dictionaries{};
  for (size_t index = 0; index < window_size; ++index) {
    dictionaries[0][index] = static_cast<uint8_t>(index);
    dictionaries[1][index] = static_cast<uint8_t>(dictionaries[0][index] + 1 + (index >> 8));
  }
  return dictionaries;
}();

void combine_probes(uint16_t* symbols, const uint8_t* first, const uint8_t* second, size_t count) {
  size_t i = 0;
  for (; i + 16 <= count; i += 16) {
#if defined(__aarch64__)
    const auto a = vld1q_u8(first + i);
    const auto b = vld1q_u8(second + i);
    const auto delta = vaddq_u8(vsubq_u8(b, a), vdupq_n_u8(127));
    const auto high = vandq_u8(delta, vmvnq_u8(vceqq_u8(a, b)));
    vst1q_u16(symbols + i, vreinterpretq_u16_u8(vzip1q_u8(a, high)));
    vst1q_u16(symbols + i + 8, vreinterpretq_u16_u8(vzip2q_u8(a, high)));
#else
    const auto a = _mm_loadu_si128(reinterpret_cast<const __m128i*>(first + i));
    const auto b = _mm_loadu_si128(reinterpret_cast<const __m128i*>(second + i));
    const auto delta = _mm_add_epi8(_mm_sub_epi8(b, a), _mm_set1_epi8(127));
    const auto high = _mm_andnot_si128(_mm_cmpeq_epi8(a, b), delta);
    _mm_storeu_si128(reinterpret_cast<__m128i*>(symbols + i), _mm_unpacklo_epi8(a, high));
    _mm_storeu_si128(reinterpret_cast<__m128i*>(symbols + i + 8), _mm_unpackhi_epi8(a, high));
#endif
  }
  for (; i < count; ++i) {
    const auto high = first[i] == second[i] ? 0 : ((second[i] - first[i] + 127) & 255);
    symbols[i] = static_cast<uint16_t>((high << 8) | first[i]);
  }
}

struct inflated_chunk {
  size_t start = 0;
  size_t end = 0;
  bool final = false;
  rapidgzip::FasterVector<uint16_t> symbols;
};

struct restore_plan {
  restore_plan(rapidgzip::FasterVector<uint16_t>&& bytes, std::span<const uint8_t> history)
      : symbols(std::move(bytes)), minimum_window_index(2 * window_size - history.size()) {
    std::iota(lookup.begin(), lookup.begin() + 256, uint8_t{0});
    std::memcpy(lookup.data() + minimum_window_index, history.data(), history.size());
  }

  void write(size_t from, uint8_t* output, size_t count) const {
    const auto* source = symbols.data() + from;
    if (minimum_window_index == window_size) {
      for (size_t i = 0; i < count; ++i) {
        output[i] = lookup[source[i]];
      }
      return;
    }
    for (size_t i = 0; i < count; ++i) {
      if (source[i] >= window_size && source[i] < minimum_window_index) {
        throw std::runtime_error("DEFLATE reference exceeds available history");
      }
      output[i] = lookup[source[i]];
    }
  }

  rapidgzip::FasterVector<uint16_t> symbols;
  std::array<uint8_t, 2 * window_size> lookup;
  size_t minimum_window_index;
};

struct restore_batch {
  std::vector<std::future<void>> writes;

  // A failed read may have already started writes into caller-owned memory.
  ~restore_batch() {
    for (auto& write : writes) {
      if (write.valid()) {
        write.wait();
      }
    }
  }
};

} // namespace

struct parallel_deflate::state {
  using bit_reader = rapidgzip::gzip::BitReader;

  state(int fd, uint64_t start, size_t compressed_size, deflate_extent extent, const std::atomic<bool>& stopping,
        unsigned workers)
      : member(fd, start, compressed_size), start_offset(start), end_bit(compressed_size * bits_per_byte),
        extent(extent), max_pending(workers + 1), stopping(stopping), inflate_pool(workers),
        restore_pool(std::min(2U, workers - 1)) {}

  ~state() {
    cancelled.store(true, std::memory_order_relaxed);
    inflate_pool.stop();
  }

  bool stop_requested() const {
    return stopping.load(std::memory_order_relaxed) || cancelled.load(std::memory_order_relaxed);
  }

  deflate_result read(uint8_t* output, uint32_t capacity) {
    constexpr size_t restore_grain = 1024 * 1024;
    restore_batch batch;
    size_t written = 0;
    while (written < capacity && !done) {
      if (!plan || position == plan->symbols.size()) {
        load_next_chunk();
      }
      const size_t amount = std::min(capacity - written, plan->symbols.size() - position);
      if (output != nullptr) {
        size_t restored = 0;
        for (; amount - restored > restore_grain; restored += restore_grain) {
          batch.writes.emplace_back();
          batch.writes.back() =
              restore_pool.submit([work = plan, from = position + restored, target = output + written + restored] {
                work->write(from, target, restore_grain);
              });
        }
        if (restored < amount) {
          plan->write(position + restored, output + written + restored, amount - restored);
        }
      }
      written += amount;
      position += amount;
      done = final && position == plan->symbols.size();
    }
    for (auto& write : batch.writes) {
      write.get();
    }
    return {static_cast<uint32_t>(written),
            done ? std::optional{start_offset + next_bit / bits_per_byte} : std::nullopt};
  }

  void submit_chunks() {
    while (pending.size() < max_pending && next_slot * chunk_bits < end_bit) {
      const size_t slot = next_slot++;
      pending.push_back(inflate_pool.submit([this, slot] {
#ifdef __APPLE__
        // Let parsing and dictionary restoration compete separately from speculative decode.
        thread_local const int priority = pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
        (void)priority;
#endif
        return speculate(slot);
      }));
    }
  }

  std::optional<inflated_chunk> speculate(size_t slot) const {
    const size_t target = slot * chunk_bits;
    const size_t finish = std::min(target + chunk_bits, end_bit);
    try {
      bit_reader reader(member.clone());
      if (slot == 0) {
        return decode(reader, finish, std::span<const uint8_t>{});
      }
      const auto search_limit = std::min(finish, target + 512 * 1024 * bits_per_byte);
      constexpr size_t search_stride = 8 * 1024 * bits_per_byte;
      unsigned attempts = 0;
      for (size_t begin = target; begin < search_limit && !stop_requested(); begin += search_stride) {
        const size_t end = std::min(begin + search_stride, search_limit);
        for (size_t cursor = begin; cursor < end && !stop_requested();) {
          reader.seekTo(cursor);
          const auto dynamic = rapidgzip::blockfinder::seekToNonFinalDynamicDeflateBlock(reader, end);
          reader.seekTo(cursor);
          const auto stored = rapidgzip::blockfinder::seekToNonFinalUncompressedDeflateBlock(reader, end);
          const auto guess = std::min(dynamic, stored.second);
          if (guess >= end) {
            break;
          }
          reader.seekTo(guess);
          try {
            return decode(reader, finish, std::nullopt);
          } catch (const std::bad_alloc&) {
            throw;
          } catch (const std::exception&) {
            // A signature can match inside compressed data. The preceding chunk certifies the boundary.
            if (++attempts == 4) {
              return std::nullopt;
            }
            cursor = guess + 1;
          }
        }
      }
    } catch (const std::bad_alloc&) {
      throw;
    } catch (const std::exception&) {
      return std::nullopt;
    }
    return std::nullopt;
  }

  void load_next_chunk() {
    const size_t start = next_bit;
    if (start >= end_bit || stop_requested()) {
      throw std::runtime_error("no next DEFLATE block");
    }
    const size_t slot = start / chunk_bits;
    // A large block can cross several slots. Finish obsolete jobs before scheduling more reads.
    while (!pending.empty() && first_slot < slot) {
      pending.front().wait();
      pending.pop_front();
      ++first_slot;
    }
    if (pending.empty()) {
      first_slot = next_slot = slot;
      submit_chunks();
    }
    auto expected = std::move(pending.front());
    pending.pop_front();
    ++first_slot;
    submit_chunks();
    auto chunk = expected.get();

    if (!chunk || chunk->start != start) {
      bit_reader reader(member.clone());
      reader.seekTo(start);
      chunk = decode(reader, std::min((slot + 1) * chunk_bits, end_bit), std::span(history.data(), history_size));
    }
    if (chunk->end <= start || chunk->end > end_bit ||
        (extent == deflate_extent::exact && chunk->final && chunk->end != end_bit)) {
      throw std::runtime_error("invalid DEFLATE chunk boundary");
    }

    auto restored = std::make_shared<restore_plan>(std::move(chunk->symbols), std::span(history.data(), history_size));
    if (!restored->symbols.empty()) {
      // Only the tail needs to be resolved before the next chunk can use its history.
      const size_t tail = std::min(restored->symbols.size(), window_size);
      const size_t retained = std::min(history_size, window_size - tail);
      if (retained != history_size) {
        std::memmove(history.data(), history.data() + history_size - retained, retained);
      }
      restored->write(restored->symbols.size() - tail, history.data() + retained, tail);
      history_size = retained + tail;
    }
    plan = std::move(restored);
    position = 0;
    next_bit = chunk->end;
    final = chunk->final;
  }

  inflated_chunk decode(bit_reader& reader, size_t finish,
                        std::optional<std::span<const uint8_t>> known_history) const {
    inflated_chunk result;
    result.start = reader.tell();
    auto buffers = std::make_unique_for_overwrite<decode_buffers>();
    inflate_stream first;
    std::optional<inflate_stream> second;
    if (!known_history) {
      second.emplace();
      if (CSV_ZLIB(inflateSetDictionary)(&first.stream, probe_dictionaries[0].data(), window_size) != Z_OK ||
          CSV_ZLIB(inflateSetDictionary)(&second->stream, probe_dictionaries[1].data(), window_size) != Z_OK) {
        throw std::runtime_error("failed to set the probe dictionaries");
      }
    } else if (!known_history->empty() &&
               CSV_ZLIB(inflateSetDictionary)(&first.stream, known_history->data(),
                                              static_cast<uint32_t>(known_history->size())) != Z_OK) {
      throw std::runtime_error("failed to set the DEFLATE dictionary");
    }

    const int initial_bits = static_cast<int>((bits_per_byte - result.start % bits_per_byte) % bits_per_byte);
    if (initial_bits != 0) {
      const int bits = static_cast<int>(reader.read(initial_bits));
      if (CSV_ZLIB(inflatePrime)(&first.stream, initial_bits, bits) != Z_OK ||
          (second && CSV_ZLIB(inflatePrime)(&second->stream, initial_bits, bits) != Z_OK)) {
        throw std::runtime_error("failed to prime the DEFLATE block offset");
      }
    }

    result.symbols.reserve(std::min((finish - result.start) / bits_per_byte * 4, max_chunk_output));
    while (!stop_requested()) {
      if (first.stream.avail_in == 0) {
        const auto bytes = reader.read(reinterpret_cast<char*>(buffers->input.data()), buffers->input.size());
        first.stream.next_in = buffers->input.data();
        first.stream.avail_in = static_cast<uint32_t>(bytes);
        if (second) {
          second->stream.next_in = first.stream.next_in;
          second->stream.avail_in = first.stream.avail_in;
        }
      }
      first.stream.next_out = buffers->first.data();
      first.stream.avail_out = buffers->first.size();
      const int status = CSV_ZLIB(inflate)(&first.stream, Z_BLOCK);
      if (status != Z_OK && status != Z_STREAM_END) {
        throw std::runtime_error("invalid DEFLATE block");
      }
      if (second) {
        second->stream.next_out = buffers->second.data();
        second->stream.avail_out = buffers->second.size();
        const int other_status = CSV_ZLIB(inflate)(&second->stream, Z_BLOCK);
        if (other_status != status || second->stream.avail_in != first.stream.avail_in ||
            second->stream.avail_out != first.stream.avail_out || second->stream.data_type != first.stream.data_type) {
          throw std::runtime_error("probe dictionaries lost alignment");
        }
      }
      const size_t produced = buffers->first.size() - first.stream.avail_out;
      const size_t offset = result.symbols.size();
      if (produced > max_chunk_output - offset) {
        throw std::runtime_error("parallel DEFLATE chunk exceeds its output limit");
      }
      if (produced != 0) {
        result.symbols.resize(offset + produced);
        auto* output = result.symbols.data() + offset;
        if (second) {
          combine_probes(output, buffers->first.data(), buffers->second.data(), produced);
        } else {
          std::copy_n(buffers->first.data(), produced, output);
        }
      }

      const size_t unused = first.stream.avail_in * bits_per_byte + (first.stream.data_type & 63);
      if (unused > reader.tell()) {
        throw std::runtime_error("invalid DEFLATE decoder position");
      }
      result.end = reader.tell() - unused;
      const bool at_boundary = (first.stream.data_type & 128) != 0;
      result.final = status == Z_STREAM_END || (at_boundary && (first.stream.data_type & 64) != 0);
      if (result.final) {
        result.end = (result.end + bits_per_byte - 1) / bits_per_byte * bits_per_byte;
        return result;
      }
      if (at_boundary && result.end >= finish) {
        return result;
      }
    }
    throw std::runtime_error("parallel DEFLATE decoding stopped");
  }

  const deflate_file_range member;
  const uint64_t start_offset;
  const size_t end_bit;
  const deflate_extent extent;
  const size_t max_pending;
  const std::atomic<bool>& stopping;
  std::atomic<bool> cancelled{false};
  std::deque<std::future<std::optional<inflated_chunk>>> pending;
  size_t next_slot = 0;
  size_t first_slot = 0;
  size_t next_bit = 0;
  size_t position = 0;
  bool final = false;
  bool done = false;
  std::array<uint8_t, window_size> history;
  size_t history_size = 0;
  std::shared_ptr<const restore_plan> plan;
  rapidgzip::ThreadPool inflate_pool;
  rapidgzip::ThreadPool restore_pool;
};

parallel_deflate::parallel_deflate(std::unique_ptr<state> state) noexcept : state_(std::move(state)) {}
parallel_deflate::~parallel_deflate() = default;

bool parallel_deflate::eligible(uint64_t compressed_size) noexcept {
  return compressed_size >= 2 * chunk_bytes &&
         compressed_size <= (std::numeric_limits<int64_t>::max() - chunk_bits) / bits_per_byte &&
         inflate_worker_count() >= 2;
}

std::unique_ptr<parallel_deflate> parallel_deflate::open(int fd, uint64_t offset, uint64_t compressed_size,
                                                         deflate_extent extent,
                                                         const std::atomic<bool>& stopping) noexcept {
  try {
    auto decoder = std::make_unique<state>(fd, offset, compressed_size, extent, stopping, inflate_worker_count());
    return std::unique_ptr<parallel_deflate>(new parallel_deflate(std::move(decoder)));
  } catch (const std::exception&) {
    return nullptr;
  }
}

std::optional<deflate_result> parallel_deflate::read(uint8_t* output, uint32_t capacity) noexcept {
  try {
    return state_->read(output, capacity);
  } catch (const std::exception&) {
    return std::nullopt;
  }
}

} // namespace csv_native
