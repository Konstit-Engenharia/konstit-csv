#include "chunk_read_ahead.hpp"
#include "zlib_compat.hpp"

#include <array>
#include <cerrno>
#include <fcntl.h>
#include <limits>
#include <unistd.h>

namespace csv_native {
namespace {

enum class gzip_phase : uint8_t { inflating, between_members, done, failed };

class gzip_reader {
public:
  explicit gzip_reader(int fd) : fd_(fcntl(fd, F_DUPFD_CLOEXEC, 0)) {
    if (fd_ < 0) {
      fail("failed to duplicate gzip file descriptor");
    } else if (CSV_ZLIB(inflateInit2)(&stream_, MAX_WBITS + 16) != Z_OK) {
      fail("failed to initialize gzip decoder");
    } else {
      initialized_ = true;
    }
  }

  ~gzip_reader() {
    ahead_.reset();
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
    ahead_ =
        chunk_read_ahead::start(capacity, this, [](void* self, uint8_t* output, uint32_t size, const auto& stopping) {
          return static_cast<gzip_reader*>(self)->inflate_chunk(output, size, &stopping);
        });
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
    if (phase_ == gzip_phase::failed) {
      return {0, chunk_status::error};
    }
    if (phase_ == gzip_phase::done) {
      return {0, chunk_status::done};
    }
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
        phase_ = gzip_phase::inflating;
      }
      const int result = CSV_ZLIB(inflate)(&stream_, Z_NO_FLUSH);
      if (result == Z_STREAM_END) {
        phase_ = gzip_phase::between_members;
      } else if (result != Z_OK) {
        return fail_read(result == Z_BUF_ERROR && input_ended_ ? "unexpected end of file" : "inflate failed");
      }
    }
    return {capacity, chunk_status::reading};
  }

  int fd_;
  off_t offset_ = 0;
  csv_zlib_stream stream_{};
  std::array<uint8_t, 256 * 1024> input_;
  std::unique_ptr<chunk_read_ahead> ahead_;
  const char* error_ = nullptr;
  gzip_phase phase_ = gzip_phase::inflating;
  bool initialized_ = false;
  bool input_ended_ = false;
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
