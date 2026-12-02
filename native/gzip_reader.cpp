#include "chunk_read_ahead.hpp"
#include "parallel_deflate.hpp"
#include "zlib_compat.hpp"

#include <array>
#include <cerrno>
#include <fcntl.h>
#include <limits>
#include <sys/stat.h>
#include <unistd.h>

namespace csv_native {
namespace {

enum class gzip_phase : uint8_t { header, inflating, between_members, done, failed };

class gzip_reader {
public:
  explicit gzip_reader(int fd) : fd_(fcntl(fd, F_DUPFD_CLOEXEC, 0)) {
    if (fd_ < 0) {
      fail("failed to duplicate gzip file descriptor");
    } else if (CSV_ZLIB(inflateInit2)(&stream_, MAX_WBITS + 16) != Z_OK) {
      fail("failed to initialize gzip decoder");
    } else {
      initialized_ = true;
      struct stat file_stat{};
      if (fstat(fd_, &file_stat) == 0 && S_ISREG(file_stat.st_mode) && file_stat.st_size > 0 &&
          parallel_deflate::eligible(file_stat.st_size)) {
        file_size_ = file_stat.st_size;
        phase_ = gzip_phase::header;
      }
    }
  }

  ~gzip_reader() {
    parallel_stopping_.store(true, std::memory_order_relaxed);
    ahead_.reset();
    parallel_.reset();
    if (initialized_) {
      CSV_ZLIB(inflateEnd)(&stream_);
    }
    if (fd_ >= 0) {
      close(fd_);
    }
  }

  gzip_reader(const gzip_reader&) = delete;
  gzip_reader& operator=(const gzip_reader&) = delete;

  void enable_read_ahead(uint32_t chunk_size) {
    if (ahead_ || phase_ == gzip_phase::done || phase_ == gzip_phase::failed) {
      return;
    }
    constexpr uint32_t minimum_capacity = 64 * 1024;
    const uint32_t read_size = chunk_size == 0 ? minimum_capacity : chunk_size;
    // Group whole consumer reads so a slot boundary cannot split a read.
    const uint32_t capacity = read_size * (1 + (minimum_capacity - 1) / read_size);
    parallel_enabled_ = file_size_ != 0;
    ahead_ =
        chunk_read_ahead::start(capacity, this, [](void* self, uint8_t* output, uint32_t size, const auto& stopping) {
          return static_cast<gzip_reader*>(self)->inflate_chunk(output, size, &stopping);
        });
    if (!ahead_) {
      parallel_enabled_ = false;
    }
  }

  int64_t read(uint8_t* output, uint64_t capacity) {
    if (!output || capacity == 0 || capacity > std::numeric_limits<uint32_t>::max()) {
      return -1;
    }
    const auto bounded_capacity = static_cast<uint32_t>(capacity);
    chunk_result result;
    if (ahead_) {
      const auto size = ahead_->status() == chunk_status::reading ? ahead_->read(output, bounded_capacity) : 0;
      result = {size, ahead_->status()};
    } else {
      result = inflate_chunk(output, bounded_capacity, nullptr);
      stream_.next_out = nullptr;
    }
    // A complete read can precede a trailer error even when inflate reports both together.
    return result.size < bounded_capacity && result.status == chunk_status::error ? int64_t{-1} : result.size;
  }

  const char* last_error() const {
    // A prefetched error is published under the producer mutex before it becomes visible here.
    return !ahead_ || ahead_->status() == chunk_status::error ? error_ : nullptr;
  }

private:
  chunk_result fail(const char* message, uint32_t written = 0) {
    phase_ = gzip_phase::failed;
    error_ = message;
    return {written, chunk_status::error};
  }

  chunk_result inflate_chunk(uint8_t* output, uint32_t capacity, const std::atomic<bool>* stopping) {
    constexpr uint64_t minimum_member_output = 1024 * 1024;
    if (!parallel_ && parallel_enabled_ && phase_ == gzip_phase::inflating &&
        stream_.total_out >= minimum_member_output && deflate_start_ < file_size_ &&
        parallel_deflate::eligible(file_size_ - deflate_start_)) {
      start_parallel();
    }
    if (!parallel_) {
      return inflate_serial(output, capacity, stopping);
    }

    const auto result = parallel_->read(output, capacity);
    if (parallel_stopping_.load(std::memory_order_relaxed)) {
      return {0, chunk_status::done};
    }
    if (!result) {
      if (!resume_serial(output, capacity, stopping)) {
        return {0, phase_ == gzip_phase::failed ? chunk_status::error : chunk_status::done};
      }
      return inflate_serial(output, capacity, stopping);
    }

    parallel_crc_ = CSV_ZLIB(crc32)(parallel_crc_, output, result->size);
    parallel_output_ += result->size;
    if (!result->end_offset) {
      return {result->size, chunk_status::reading};
    }

    if (const char* error = finish_parallel_member(*result->end_offset)) {
      return fail(error, result->size);
    }
    if (result->size == capacity) {
      return {capacity, chunk_status::reading};
    }
    const auto tail = inflate_serial(output + result->size, capacity - result->size, stopping);
    return {result->size + tail.size, tail.status};
  }

  void start_parallel() {
    parallel_ = parallel_deflate::open(fd_, deflate_start_, file_size_ - deflate_start_, deflate_extent::upper_bound,
                                       parallel_stopping_);
    if (parallel_) {
      // The serial decoder has already validated the header and delivered a prefix of this member.
      uint64_t remaining = stream_.total_out;
      while (remaining != 0) {
        const auto count = static_cast<uint32_t>(std::min<uint64_t>(remaining, std::numeric_limits<uint32_t>::max()));
        const auto skipped = parallel_->read(nullptr, count);
        if (!skipped || skipped->size != count) {
          break;
        }
        remaining -= count;
      }
      if (remaining == 0) {
        parallel_output_ = stream_.total_out;
        parallel_crc_ = serial_crc_;
        return;
      }
      parallel_.reset();
    }
    parallel_enabled_ = false;
  }

  bool resume_serial(uint8_t* output, uint32_t capacity, const std::atomic<bool>* stopping) {
    parallel_.reset();
    parallel_enabled_ = false;
    // Positional worker reads leave zlib at the end of the initial serial prefix.
    while (stream_.total_out < parallel_output_) {
      const auto count = static_cast<uint32_t>(std::min<uint64_t>(capacity, parallel_output_ - stream_.total_out));
      const auto result = inflate_serial(output, count, stopping, true);
      if (result.status != chunk_status::reading || result.size != count) {
        break;
      }
    }
    if (phase_ == gzip_phase::failed || parallel_stopping_.load(std::memory_order_relaxed)) {
      return false;
    }
    if (stream_.total_out != parallel_output_ || serial_crc_ != parallel_crc_) {
      fail("parallel gzip output differs from the DEFLATE stream");
      return false;
    }
    return true;
  }

  const char* finish_parallel_member(uint64_t trailer_offset) {
    parallel_.reset();
    // The gzip trailer stores the CRC32 and the uncompressed size modulo 2^32 in little-endian order.
    std::array<uint32_t, 2> trailer;
    if (trailer_offset > static_cast<uint64_t>(std::numeric_limits<off_t>::max()) - sizeof(trailer)) {
      return "gzip offset exceeds the platform file limit";
    }
    auto* bytes = reinterpret_cast<uint8_t*>(trailer.data());
    size_t length = 0;
    while (length < sizeof(trailer)) {
      const auto count =
          pread(fd_, bytes + length, sizeof(trailer) - length, static_cast<off_t>(trailer_offset + length));
      if (count < 0 && errno == EINTR) {
        continue;
      }
      if (count <= 0) {
        return count == 0 ? "unexpected end of file" : "failed to read gzip file";
      }
      length += count;
    }
    if (trailer[0] != parallel_crc_ || trailer[1] != static_cast<uint32_t>(parallel_output_)) {
      return "inflate failed";
    }
    offset_ = static_cast<off_t>(trailer_offset + length);
    stream_.avail_in = 0;
    input_ended_ = false;
    phase_ = gzip_phase::between_members;
    return nullptr;
  }

  chunk_result inflate_serial(uint8_t* output, uint32_t capacity, const std::atomic<bool>* stopping,
                              bool stop_at_member_end = false) {
    if (phase_ == gzip_phase::failed) {
      return {0, chunk_status::error};
    }
    if (phase_ == gzip_phase::done) {
      return {0, chunk_status::done};
    }
    // zlib-ng may fold the gzip CRC internally until it reaches the trailer.
    const bool track_crc = file_size_ != 0 && (parallel_enabled_ || stopping == nullptr || stop_at_member_end);
    stream_.next_out = output;
    stream_.avail_out = capacity;
    const auto fail_read = [this, capacity](const char* message) {
      return fail(message, capacity - stream_.avail_out);
    };
    while (stream_.avail_out > 0) {
      if (stopping && stopping->load(std::memory_order_relaxed)) {
        return {0, chunk_status::done};
      }
      if (stream_.avail_in == 0 && !input_ended_) {
        // Positional reads keep the decoder independent of the descriptor used for format detection.
        const auto size = pread(fd_, input_.data(), input_.size(), offset_);
        if (size < 0) {
          if (errno == EINTR) {
            continue;
          }
          return fail_read("failed to read gzip file");
        }
        if (size > std::numeric_limits<off_t>::max() - offset_) {
          return fail_read("gzip offset exceeds the platform file limit");
        }
        offset_ += size;
        input_ended_ = size == 0;
        stream_.avail_in = static_cast<uint32_t>(size);
        stream_.next_in = input_.data();
      }

      if (phase_ == gzip_phase::between_members) {
        // A validated member can be followed by another member or by file EOF.
        if (stream_.avail_in == 0 && input_ended_) {
          phase_ = gzip_phase::done;
          return {capacity - stream_.avail_out, chunk_status::done};
        }
        if (CSV_ZLIB(inflateReset)(&stream_) != Z_OK) {
          return fail_read("failed to reset gzip decoder");
        }
        serial_crc_ = 0;
        phase_ = track_crc ? gzip_phase::header : gzip_phase::inflating;
      }
      // Z_BLOCK stops at the byte immediately after the validated gzip header.
      const bool reading_header = phase_ == gzip_phase::header;
      const auto* before = stream_.next_out;
      const uint32_t available = stream_.avail_out;
      const int result = CSV_ZLIB(inflate)(&stream_, reading_header ? Z_BLOCK : Z_NO_FLUSH);
      if (track_crc && available > stream_.avail_out) {
        serial_crc_ = CSV_ZLIB(crc32)(serial_crc_, before, available - stream_.avail_out);
      }
      if (reading_header && result == Z_OK && (stream_.data_type & 128) != 0) {
        deflate_start_ = offset_ - stream_.avail_in;
        phase_ = gzip_phase::inflating;
      }
      if (result == Z_STREAM_END) {
        phase_ = gzip_phase::between_members;
        if (stop_at_member_end) {
          return {capacity - stream_.avail_out, chunk_status::done};
        }
      } else if (result != Z_OK) {
        return fail_read(result == Z_BUF_ERROR && input_ended_ ? "unexpected end of file" : "inflate failed");
      }
    }
    return {capacity, chunk_status::reading};
  }

  int fd_;
  off_t offset_ = 0;
  uint64_t file_size_ = 0;
  uint64_t deflate_start_ = 0;
  uint64_t parallel_output_ = 0;
  uint32_t serial_crc_ = 0;
  uint32_t parallel_crc_ = 0;
  csv_zlib_stream stream_{};
  std::array<uint8_t, 256 * 1024> input_;
  std::atomic<bool> parallel_stopping_{false};
  std::unique_ptr<parallel_deflate> parallel_;
  std::unique_ptr<chunk_read_ahead> ahead_;
  const char* error_ = nullptr;
  gzip_phase phase_ = gzip_phase::inflating;
  bool initialized_ = false;
  bool input_ended_ = false;
  bool parallel_enabled_ = false;
};

} // namespace
} // namespace csv_native

#define CSV_EXPORT extern "C" __attribute__((visibility("default")))

CSV_EXPORT void* csv_gzip_reader_create(int fd) { return new (std::nothrow) csv_native::gzip_reader(fd); }

CSV_EXPORT void csv_gzip_reader_destroy(void* reader) { delete static_cast<csv_native::gzip_reader*>(reader); }

CSV_EXPORT void csv_gzip_reader_enable_read_ahead(void* reader, uint32_t chunk_size) {
  if (reader != nullptr) {
    static_cast<csv_native::gzip_reader*>(reader)->enable_read_ahead(chunk_size);
  }
}

CSV_EXPORT int64_t csv_gzip_reader_read(void* reader, uint8_t* output, uint64_t capacity) {
  return reader == nullptr ? -1 : static_cast<csv_native::gzip_reader*>(reader)->read(output, capacity);
}

CSV_EXPORT const char* csv_gzip_reader_last_error(void* reader) {
  return reader == nullptr ? nullptr : static_cast<csv_native::gzip_reader*>(reader)->last_error();
}
