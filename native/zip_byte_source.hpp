#pragma once

#include "zlib_compat.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <unistd.h>
#include <utility>
#include <vector>

namespace csv_native {

class zip_byte_source {
public:
  virtual ~zip_byte_source() = default;
  virtual bool read_at(uint64_t offset, uint8_t* output, size_t length) = 0;
};

class zip_file_source final : public zip_byte_source {
public:
  explicit zip_file_source(int fd) : fd_(fd) {}
  ~zip_file_source() override { ::close(fd_); }

  zip_file_source(const zip_file_source&) = delete;
  zip_file_source& operator=(const zip_file_source&) = delete;

  bool read_at(uint64_t offset, uint8_t* output, size_t length) override {
    while (length != 0) {
      const ssize_t received = ::pread(fd_, output, length, static_cast<off_t>(offset));
      if (received < 0 && errno == EINTR) {
        continue;
      }
      if (received <= 0) {
        return false;
      }
      const auto consumed = static_cast<size_t>(received);
      offset += consumed;
      output += consumed;
      length -= consumed;
    }
    return true;
  }

private:
  int fd_;
};

// This source is published after a complete size and CRC check. Checkpoints
// retain decoder state, and the tail serves the ZIP directory's initial reads.
class zip_deflated_source final : public zip_byte_source {
public:
  static constexpr uint32_t block_size = 256 * 1024;

  zip_deflated_source(std::shared_ptr<zip_byte_source> outer, uint64_t compressed_start, uint64_t compressed_size,
                      uint64_t size)
      : outer_(std::move(outer)), compressed_start_(compressed_start), compressed_size_(compressed_size), size_(size),
        tail_start_(size - std::min<uint64_t>(size, block_size)),
        checkpoint_stride_(std::max<uint64_t>(4 * 1024 * 1024, size / 32 + 1)) {}

  uint8_t* validation_buffer() { return block_.data(); }

  void keep_tail(uint64_t offset, uint64_t length) {
    const uint64_t start = std::max(offset, tail_start_);
    const uint64_t end = std::min(offset + length, size_);
    if (start < end) {
      std::memcpy(tail_.data() + (start - tail_start_), block_.data() + (start - offset), end - start);
    }
  }

  bool checkpoint(uint64_t offset, uint64_t compressed_offset, csv_zlib_stream& stream) {
    const uint64_t previous = checkpoints_.empty() ? 0 : checkpoints_.back()->offset;
    if (offset >= tail_start_ || offset - previous < checkpoint_stride_) {
      return true;
    }
    auto saved = std::make_unique<decode_checkpoint>();
    saved->offset = offset;
    saved->compressed_offset = compressed_offset;
    if (!saved->decoder.copy(stream)) {
      return false;
    }
    checkpoints_.push_back(std::move(saved));
    return true;
  }

  bool read_at(uint64_t offset, uint8_t* output, size_t length) override {
    if (offset > size_ || length > size_ - offset) {
      return false;
    }
    // Directory readers and read-ahead producers can share the verified source.
    const std::lock_guard lock(mutex_);
    while (length != 0) {
      if (offset >= tail_start_) {
        std::memcpy(output, tail_.data() + (offset - tail_start_), length);
        return true;
      }
      if ((offset < block_start_ || offset >= decoded_) && !seek_block(offset)) {
        return false;
      }
      const size_t count = static_cast<size_t>(std::min<uint64_t>(length, decoded_ - offset));
      std::memcpy(output, block_.data() + (offset - block_start_), count);
      output += count;
      length -= count;
      offset += count;
    }
    return true;
  }

private:
  struct inflater {
    csv_zlib_stream stream{};
    bool active = false;

    inflater() = default;
    inflater(const inflater&) = delete;
    inflater& operator=(const inflater&) = delete;
    ~inflater() { close(); }

    void close() {
      if (active) {
        CSV_ZLIB(inflateEnd)(&stream);
        active = false;
      }
      stream = {};
    }

    bool copy(csv_zlib_stream& other) {
      if (CSV_ZLIB(inflateCopy)(&stream, &other) != Z_OK) {
        return false;
      }
      // Unconsumed input is read again at the saved compressed offset.
      stream.next_in = nullptr;
      stream.avail_in = 0;
      stream.next_out = nullptr;
      stream.avail_out = 0;
      active = true;
      return true;
    }
  };

  struct decode_checkpoint {
    uint64_t offset;
    uint64_t compressed_offset;
    inflater decoder;
  };

  bool seek_block(uint64_t offset) {
    const auto after = std::upper_bound(checkpoints_.begin(), checkpoints_.end(), offset,
                                        [](uint64_t target, const auto& saved) { return target < saved->offset; });
    auto* saved = after == checkpoints_.begin() ? nullptr : (after - 1)->get();
    if (!decoder_.active || offset < block_start_ || (saved != nullptr && saved->offset > decoded_)) {
      decoder_.close();
      if (saved == nullptr) {
        if (CSV_ZLIB(inflateInit2)(&decoder_.stream, -MAX_WBITS) != Z_OK) {
          return false;
        }
        decoder_.active = true;
        compressed_ = 0;
        decoded_ = 0;
      } else {
        if (!decoder_.copy(saved->decoder.stream)) {
          return false;
        }
        compressed_ = saved->compressed_offset;
        decoded_ = saved->offset;
      }
    }
    while (decoded_ <= offset) {
      if (!decode_block()) {
        // A partial block is unusable if a positional read or inflation fails.
        decoder_.close();
        block_start_ = decoded_ = 0;
        return false;
      }
    }
    return true;
  }

  bool decode_block() {
    auto& stream = decoder_.stream;
    block_start_ = decoded_;
    const auto size = static_cast<uint32_t>(std::min<uint64_t>(block_size, tail_start_ - decoded_));
    stream.next_out = block_.data();
    stream.avail_out = size;
    while (stream.avail_out != 0) {
      if (stream.avail_in == 0 && compressed_ < compressed_size_) {
        const auto count = static_cast<uint32_t>(std::min<uint64_t>(input_.size(), compressed_size_ - compressed_));
        if (!outer_->read_at(compressed_start_ + compressed_, input_.data(), count)) {
          return false;
        }
        compressed_ += count;
        stream.next_in = input_.data();
        stream.avail_in = count;
      }
      const uint32_t input_before = stream.avail_in;
      const uint32_t output_before = stream.avail_out;
      const int result = CSV_ZLIB(inflate)(&stream, Z_NO_FLUSH);
      if (result != Z_OK && result != Z_BUF_ERROR) {
        return false;
      }
      if (input_before == stream.avail_in && output_before == stream.avail_out) {
        return false;
      }
    }
    decoded_ += size;
    return true;
  }

  std::shared_ptr<zip_byte_source> outer_;
  const uint64_t compressed_start_;
  const uint64_t compressed_size_;
  const uint64_t size_;
  const uint64_t tail_start_;
  const uint64_t checkpoint_stride_;
  std::vector<std::unique_ptr<decode_checkpoint>> checkpoints_;
  std::mutex mutex_;
  std::array<uint8_t, block_size> tail_;
  std::array<uint8_t, block_size> block_;
  std::array<uint8_t, block_size> input_;
  inflater decoder_;
  uint64_t compressed_ = 0;
  uint64_t block_start_ = 0;
  uint64_t decoded_ = 0;
};

} // namespace csv_native
