#include "chunk_read_ahead.hpp"
#include "parallel_deflate.hpp"
#include "zip_byte_source.hpp"
#include "zip_read_ahead.hpp"
#include "zlib_compat.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <limits>
#include <memory>
#include <new>
#include <optional>
#include <string>
#include <string_view>
#include <sys/types.h>
#include <unistd.h>
#include <utility>
#include <vector>

#if defined(_WIN32)
#define CSV_EXPORT extern "C" __declspec(dllexport)
#else
#define CSV_EXPORT extern "C" __attribute__((visibility("default")))
#endif

namespace csv_native {

namespace {

constexpr uint32_t local_file_header_signature = 0x04034b50;
constexpr uint32_t central_directory_header_signature = 0x02014b50;
constexpr uint32_t end_of_central_directory_signature = 0x06054b50;
constexpr uint32_t zip64_end_of_central_directory_signature = 0x06064b50;
constexpr uint32_t zip64_end_of_central_directory_locator_signature = 0x07064b50;
constexpr uint16_t zip64_extra_field_id = 0x0001;
constexpr uint16_t stored_method = 0;
constexpr uint16_t deflate_method = 8;
constexpr uint16_t encrypted_flag = 1U << 0;
constexpr uint16_t strong_encryption_flag = 1U << 6;
constexpr uint16_t masked_header_values_flag = 1U << 13;
constexpr size_t local_file_header_size = 30;
constexpr size_t central_directory_header_size = 46;
constexpr size_t end_of_central_directory_size = 22;
constexpr size_t maximum_zip_comment_size = 65'535;
constexpr size_t inflate_input_size = 256 * 1024;

uint16_t read_u16(const uint8_t* data) {
  return static_cast<uint16_t>(data[0]) | static_cast<uint16_t>(static_cast<uint16_t>(data[1]) << 8U);
}

uint32_t read_u32(const uint8_t* data) {
  return static_cast<uint32_t>(data[0]) | (static_cast<uint32_t>(data[1]) << 8U) |
         (static_cast<uint32_t>(data[2]) << 16U) | (static_cast<uint32_t>(data[3]) << 24U);
}

uint64_t read_u64(const uint8_t* data) {
  return static_cast<uint64_t>(read_u32(data)) | (static_cast<uint64_t>(read_u32(data + 4)) << 32U);
}

bool add_within(uint64_t left, uint64_t right, uint64_t upper_bound, uint64_t& result) {
  if (right > upper_bound || left > upper_bound - right) {
    return false;
  }
  result = left + right;
  return result <= upper_bound;
}

bool is_os_metadata_entry(std::string_view name) {
  for (size_t separator = name.find('/'); separator != std::string_view::npos; separator = name.find('/')) {
    const std::string_view directory = name.substr(0, separator);
    if (directory == "__MACOSX" || directory == ".AppleDouble") {
      return true;
    }
    name.remove_prefix(separator + 1);
  }
  if (name.starts_with("._")) {
    return true;
  }

  constexpr std::array<std::string_view, 5> metadata_names = {".ds_store", "thumbs.db", "ehthumbs.db",
                                                              "ehthumbs_vista.db", "desktop.ini"};
  return std::any_of(metadata_names.begin(), metadata_names.end(), [name](std::string_view metadata_name) {
    return std::equal(name.begin(), name.end(), metadata_name.begin(), metadata_name.end(),
                      [](char character, char expected) {
                        if (character >= 'A' && character <= 'Z') {
                          character = static_cast<char>(character + ('a' - 'A'));
                        }
                        return character == expected;
                      });
  });
}

struct zip_entry_metadata {
  uint16_t flags = 0;
  uint16_t method = 0;
  uint32_t expected_crc32 = 0;
  uint64_t compressed_size = 0;
  uint64_t uncompressed_size = 0;
  uint64_t local_header_offset = 0;
};

struct zip_directory {
  uint64_t cursor = 0;
  uint64_t end = 0;
  uint64_t entries_remaining = 0;
};

struct zip_directory_entry {
  std::array<uint8_t, central_directory_header_size> header{};
  std::vector<uint8_t> name;
  uint64_t extra_offset = 0;
  uint16_t extra_size = 0;
};

enum class zip_reader_mode : uint8_t { directory, entry };

struct verified_zip_range {
  uint64_t start;
  uint64_t size;
  std::shared_ptr<zip_byte_source> source;
};

} // namespace

class zip_reader;

struct zip_source {
  const char* path = nullptr;
  const zip_reader* parent = nullptr;
};

class zip_reader {
public:
  explicit zip_reader(zip_source source) {
    if (open_source(source)) {
      locate_central_directory(directory_);
    }
  }

  zip_reader(zip_source source, const uint8_t* entry_name, size_t entry_name_len, uint64_t maximum_output_size,
             uint32_t maximum_compression_ratio)
      : mode_(zip_reader_mode::entry), maximum_output_size_(maximum_output_size),
        maximum_compression_ratio_(maximum_compression_ratio) {
    if (entry_name == nullptr || entry_name_len == 0) {
      fail("ZIP entry name must not be empty");
      return;
    }
    if (maximum_output_size == 0) {
      fail("ZIP maximum decompressed byte count must be positive");
      return;
    }
    if (maximum_compression_ratio == 0) {
      fail("ZIP maximum compression ratio must be positive");
      return;
    }

    entry_name_.assign(reinterpret_cast<const char*>(entry_name), entry_name_len);
    if (entry_name_.back() == '/') {
      fail("ZIP entry is a directory");
      return;
    }

    if (open_source(source) && locate_entry()) {
      open_entry();
    }
  }

  ~zip_reader() {
    parallel_ahead_.reset();
    parallel_inflate_.reset();
    ahead_.reset();
    close_inflate();
    if (file_ != nullptr) {
      std::fclose(file_);
    }
  }

  zip_reader(const zip_reader&) = delete;
  zip_reader& operator=(const zip_reader&) = delete;

  void enable_read_ahead(uint32_t chunk_size) {
    // Amortize the handoff even for consumers requesting a few bytes at a time.
    const uint32_t capacity = std::max(chunk_size, uint32_t{64 * 1024});
    if (mode_ != zip_reader_mode::entry || parallel_ahead_ || ahead_ || verifying_source_ ||
        status_ != chunk_status::reading || entry_.uncompressed_size <= capacity) {
      return;
    }
    // Continue reading synchronously if a spare buffer or thread is unavailable.
    ahead_ = chunk_read_ahead::start(capacity, this, read_ahead_chunk);
  }

  bool can_read_parallel(uint32_t capacity) const {
    constexpr uint64_t minimum_size = 32 * 1024 * 1024;
    return mode_ == zip_reader_mode::entry && file_ != nullptr && !parallel_ahead_ && !ahead_ && !verifying_source_ &&
           status_ == chunk_status::reading && output_size_ == 0 && entry_.method == deflate_method && capacity != 0 &&
           entry_.uncompressed_size >= std::max(minimum_size, uint64_t{2} * capacity) &&
           parallel_deflate::eligible(entry_.compressed_size);
  }

  bool start_parallel(uint32_t capacity, const std::array<uint8_t*, 3>& buffers) {
    if (!can_read_parallel(capacity) || std::ranges::find(buffers, nullptr) != buffers.end() ||
        buffers[0] == buffers[1] || buffers[0] == buffers[2] || buffers[1] == buffers[2]) {
      return false;
    }
    parallel_inflate_ = parallel_deflate::open(::fileno(file_), data_offset_, entry_.compressed_size,
                                               deflate_extent::exact, parallel_stopping_);
    if (!parallel_inflate_) {
      return false;
    }
    parallel_ahead_ = zip_read_ahead::start(capacity, this, read_ahead_chunk, buffers, parallel_stopping_);
    if (!parallel_ahead_) {
      parallel_inflate_.reset();
      return false;
    }
    return true;
  }

  uint64_t read(uint8_t* output, uint64_t output_capacity) {
    if (mode_ != zip_reader_mode::entry || verifying_source_ || status() != chunk_status::reading) {
      return 0;
    }
    if (parallel_ahead_) {
      if (const auto size = parallel_ahead_->take(output, output_capacity)) {
        return *size;
      }
      parallel_ahead_.reset();
      parallel_inflate_.reset();
      fail("invalid ZIP read-ahead buffer handoff");
      return 0;
    }
    if (output == nullptr || output_capacity == 0) {
      ahead_.reset();
      fail("ZIP output buffer must not be empty");
      return 0;
    }

    const uint32_t bounded_capacity =
        static_cast<uint32_t>(std::min<uint64_t>(output_capacity, std::numeric_limits<uint32_t>::max()));
    return ahead_ ? ahead_->read(output, bounded_capacity) : read_entry(output, bounded_capacity);
  }

  chunk_status status() const {
    return parallel_ahead_ ? parallel_ahead_->status() : ahead_ ? ahead_->status() : status_;
  }

  std::string_view entry_name() const { return entry_name_; }

  bool verify_stored_archive() {
    if (mode_ != zip_reader_mode::entry || entry_.method != stored_method || ahead_) {
      return false;
    }
    while (status_ == chunk_status::reading) {
      read_stored(input_buffer_.data(), static_cast<uint32_t>(input_buffer_.size()));
    }
    return verified_range_.has_value();
  }

  chunk_status verify_nested_archive() {
    if (mode_ != zip_reader_mode::entry || parallel_ahead_ || ahead_ || status_ == chunk_status::error) {
      return chunk_status::error;
    }
    if (entry_.method == stored_method) {
      return verify_stored_archive() ? chunk_status::done : chunk_status::error;
    }
    if (verified_range_) {
      return chunk_status::done;
    }
    if (!verifying_source_ && !start_deflated_verification()) {
      return chunk_status::error;
    }
    auto& source = *verifying_source_;
    // Yield to the caller between groups of blocks during a large verification.
    for (unsigned block = 0; block < 16 && status_ == chunk_status::reading; ++block) {
      const uint64_t start = output_size_;
      const uint64_t size = read_deflated(source.validation_buffer(), zip_deflated_source::block_size);
      if (status_ == chunk_status::error) {
        verifying_source_.reset();
        return chunk_status::error;
      }
      source.keep_tail(start, size);
      if (status_ == chunk_status::reading) {
        const uint64_t consumed = entry_.compressed_size - compressed_remaining_ - inflate_stream_.avail_in;
        if (!source.checkpoint(output_size_, consumed, inflate_stream_)) {
          verifying_source_.reset();
          fail("failed to save nested ZIP decoder state");
          return chunk_status::error;
        }
      }
    }
    if (status_ == chunk_status::done) {
      verified_range_ = verified_zip_range{0, output_size_, std::move(verifying_source_)};
    }
    return status_;
  }

  std::string_view next_directory_name() {
    if (mode_ != zip_reader_mode::directory || status_ != chunk_status::reading) {
      return {};
    }
    while (directory_.entries_remaining != 0) {
      if (!read_directory_entry(directory_, directory_entry_)) {
        return {};
      }
      const auto& name = directory_entry_.name;
      if (!name.empty()) {
        return {reinterpret_cast<const char*>(name.data()), name.size()};
      }
    }
    status_ = chunk_status::done;
    return {};
  }

  const char* last_error() const { return status() == chunk_status::error ? error_.c_str() : ""; }

private:
  static chunk_result read_ahead_chunk(void* self, uint8_t* output, uint32_t capacity, const std::atomic<bool>&) {
    auto& reader = *static_cast<zip_reader*>(self);
    const auto written = reader.read_entry(output, capacity);
    return {reader.status_ == chunk_status::error ? 0 : static_cast<uint32_t>(written), reader.status_};
  }

  uint64_t read_entry(uint8_t* output, uint32_t capacity) {
    if (parallel_inflate_) {
      const auto result = parallel_inflate_->read(output, capacity);
      if (result && (result->size != 0 || result->end_offset) &&
          result->size <= entry_.uncompressed_size - output_size_) {
        if (!account_output(output, result->size)) {
          return 0;
        }
        if (result->end_offset) {
          finish_entry();
        }
        return result->size;
      }
      if (!resume_deflated(output, capacity)) {
        return 0;
      }
    }
    return entry_.method == stored_method ? read_stored(output, capacity) : read_deflated(output, capacity);
  }

  bool resume_deflated(uint8_t* output, uint32_t capacity) {
    parallel_inflate_.reset();
    // Positioned reads leave the serial inflater at the start of the member. Replay the emitted prefix into the free
    // slot.
    const uint64_t emitted = output_size_;
    const uint32_t emitted_crc = crc32_;
    output_size_ = 0;
    crc32_ = 0;
    while (output_size_ < emitted && status_ == chunk_status::reading) {
      if (parallel_stopping_.load(std::memory_order_relaxed)) {
        return false;
      }
      const auto size = static_cast<uint32_t>(std::min<uint64_t>(capacity, emitted - output_size_));
      if (read_deflated(output, size) == 0) {
        break;
      }
    }
    if (status_ != chunk_status::error && (output_size_ != emitted || crc32_ != emitted_crc)) {
      return fail("parallel ZIP output differs from the DEFLATE stream");
    }
    return status_ == chunk_status::reading && !parallel_stopping_.load(std::memory_order_relaxed);
  }

  bool start_deflated_verification() {
    if (status_ != chunk_status::reading || compressed_remaining_ != entry_.compressed_size) {
      return fail("nested ZIP verification requires an unread deflated entry");
    }
    auto outer = share_archive_source();
    if (!outer) {
      return fail("failed to open nested ZIP file range");
    }
    verifying_source_ = std::make_shared<zip_deflated_source>(std::move(outer), file_start_ + data_offset_,
                                                              entry_.compressed_size, entry_.uncompressed_size);
    return true;
  }

  bool open_source(zip_source source) {
    if (source.parent == nullptr) {
      return open_file(source.path);
    }
    const zip_reader& parent = *source.parent;
    if (parent.parallel_ahead_ || parent.ahead_ || !parent.verified_range_) {
      return fail("nested ZIP requires a verified entry");
    }
    const auto& range = *parent.verified_range_;
    nested_source_ = range.source ? range.source : parent.share_archive_source();
    if (!nested_source_) {
      return fail("failed to open nested ZIP file range");
    }
    file_start_ = range.start;
    file_size_ = range.size;
    return true;
  }

  std::shared_ptr<zip_byte_source> share_archive_source() const {
    if (nested_source_) {
      return nested_source_;
    }
    const int fd = ::fcntl(::fileno(file_), F_DUPFD_CLOEXEC, 0);
    return fd < 0 ? nullptr : std::make_shared<zip_file_source>(fd);
  }

  bool open_file(const char* path) {
    if (path == nullptr) {
      return fail("ZIP path is null");
    }
    file_ = std::fopen(path, "rb");
    if (file_ == nullptr) {
      return fail("failed to open ZIP file");
    }
    return find_file_size();
  }

  bool find_file_size() {
    if (::fseeko(file_, 0, SEEK_END) != 0) {
      return fail("failed to seek ZIP file");
    }
    const off_t end = ::ftello(file_);
    if (end < 0) {
      return fail("failed to determine ZIP file size");
    }
    file_size_ = static_cast<uint64_t>(end);
    return true;
  }

  bool seek(uint64_t offset) {
    if (offset > static_cast<uint64_t>(std::numeric_limits<off_t>::max())) {
      return fail("ZIP offset exceeds the platform file limit");
    }
    if (::fseeko(file_, static_cast<off_t>(offset), SEEK_SET) != 0) {
      return fail("failed to seek ZIP file");
    }
    return true;
  }

  bool read_exact_at(uint64_t offset, uint8_t* output, size_t length) {
    uint64_t end = 0;
    if (!add_within(offset, length, file_size_, end)) {
      return fail("ZIP structure points outside the file");
    }
    if (nested_source_) {
      return nested_source_->read_at(file_start_ + offset, output, length) || fail("failed to read ZIP structure");
    }
    if (!seek(offset)) {
      return false;
    }
    if (length != 0 && std::fread(output, 1, length, file_) != length) {
      return fail("failed to read ZIP structure");
    }
    return true;
  }

  bool locate_central_directory(zip_directory& directory) {
    if (file_size_ < end_of_central_directory_size) {
      return fail("ZIP file is too small");
    }

    const uint64_t tail_size = std::min<uint64_t>(file_size_, end_of_central_directory_size + maximum_zip_comment_size);
    const uint64_t tail_offset = file_size_ - tail_size;
    std::vector<uint8_t> tail(static_cast<size_t>(tail_size));
    if (!read_exact_at(tail_offset, tail.data(), tail.size())) {
      return false;
    }

    size_t end_record_index = tail.size();
    for (size_t index = tail.size() - end_of_central_directory_size + 1; index-- > 0;) {
      if (read_u32(tail.data() + index) != end_of_central_directory_signature) {
        continue;
      }
      const uint16_t comment_size = read_u16(tail.data() + index + 20);
      if (index + end_of_central_directory_size + comment_size == tail.size()) {
        end_record_index = index;
        break;
      }
    }
    if (end_record_index == tail.size()) {
      return fail("ZIP end-of-central-directory record was not found");
    }

    const uint8_t* end_record = tail.data() + end_record_index;
    const uint64_t end_record_offset = tail_offset + end_record_index;
    const uint16_t disk_number = read_u16(end_record + 4);
    const uint16_t central_directory_disk = read_u16(end_record + 6);
    const uint16_t entries_on_disk_16 = read_u16(end_record + 8);
    const uint16_t entry_count_16 = read_u16(end_record + 10);
    const uint32_t central_directory_size_32 = read_u32(end_record + 12);
    const uint32_t central_directory_offset_32 = read_u32(end_record + 16);

    uint64_t entry_count = entry_count_16;
    uint64_t central_directory_size = central_directory_size_32;
    uint64_t central_directory_offset = central_directory_offset_32;
    const bool needs_zip64 = entries_on_disk_16 == std::numeric_limits<uint16_t>::max() ||
                             entry_count_16 == std::numeric_limits<uint16_t>::max() ||
                             central_directory_size_32 == std::numeric_limits<uint32_t>::max() ||
                             central_directory_offset_32 == std::numeric_limits<uint32_t>::max();

    if (needs_zip64) {
      if (end_record_offset < 20) {
        return fail("ZIP64 locator is missing");
      }
      std::array<uint8_t, 20> locator{};
      if (!read_exact_at(end_record_offset - locator.size(), locator.data(), locator.size())) {
        return false;
      }
      if (read_u32(locator.data()) != zip64_end_of_central_directory_locator_signature) {
        return fail("ZIP64 locator is invalid");
      }
      if (read_u32(locator.data() + 4) != 0 || read_u32(locator.data() + 16) != 1) {
        return fail("multi-disk ZIP archives are not supported");
      }

      const uint64_t zip64_end_offset = read_u64(locator.data() + 8);
      std::array<uint8_t, 56> zip64_end{};
      if (!read_exact_at(zip64_end_offset, zip64_end.data(), zip64_end.size())) {
        return false;
      }
      if (read_u32(zip64_end.data()) != zip64_end_of_central_directory_signature ||
          read_u64(zip64_end.data() + 4) < 44) {
        return fail("ZIP64 end-of-central-directory record is invalid");
      }
      if (read_u32(zip64_end.data() + 16) != 0 || read_u32(zip64_end.data() + 20) != 0 ||
          read_u64(zip64_end.data() + 24) != read_u64(zip64_end.data() + 32)) {
        return fail("multi-disk ZIP archives are not supported");
      }
      entry_count = read_u64(zip64_end.data() + 32);
      central_directory_size = read_u64(zip64_end.data() + 40);
      central_directory_offset = read_u64(zip64_end.data() + 48);
    } else if (disk_number != 0 || central_directory_disk != 0 || entries_on_disk_16 != entry_count_16) {
      return fail("multi-disk ZIP archives are not supported");
    }

    uint64_t central_directory_end = 0;
    if (!add_within(central_directory_offset, central_directory_size, end_record_offset, central_directory_end)) {
      return fail("ZIP central directory is outside the file");
    }
    if (entry_count > central_directory_size / central_directory_header_size) {
      return fail("ZIP central directory entry count is invalid");
    }
    directory = {central_directory_offset, central_directory_end, entry_count};
    return true;
  }

  bool read_directory_entry(zip_directory& directory, zip_directory_entry& entry) {
    if (!read_exact_at(directory.cursor, entry.header.data(), entry.header.size())) {
      return false;
    }
    const uint8_t* header = entry.header.data();
    if (read_u32(header) != central_directory_header_signature) {
      return fail("ZIP central directory header is invalid");
    }

    const uint16_t name_size = read_u16(header + 28);
    const uint16_t extra_size = read_u16(header + 30);
    const uint16_t comment_size = read_u16(header + 32);
    const uint64_t record_size =
        central_directory_header_size + static_cast<uint64_t>(name_size) + extra_size + comment_size;
    uint64_t next_cursor = 0;
    if (!add_within(directory.cursor, record_size, directory.end, next_cursor)) {
      return fail("ZIP central directory entry is truncated");
    }

    entry.name.resize(name_size);
    if (!read_exact_at(directory.cursor + central_directory_header_size, entry.name.data(), entry.name.size())) {
      return false;
    }
    entry.extra_offset = directory.cursor + central_directory_header_size + name_size;
    entry.extra_size = extra_size;
    directory.cursor = next_cursor;
    --directory.entries_remaining;
    return true;
  }

  bool locate_entry() {
    zip_directory directory;
    if (!locate_central_directory(directory)) {
      return false;
    }
    central_directory_offset_ = directory.cursor;
    const bool select_only_file = entry_name_ == "*";
    bool found = false;
    zip_directory_entry candidate;
    while (directory.entries_remaining != 0) {
      if (!read_directory_entry(directory, candidate)) {
        return false;
      }
      const auto& name = candidate.name;
      const bool is_file = !name.empty() && name.back() != '/';
      const bool matches =
          select_only_file
              ? is_file &&
                    !is_os_metadata_entry(std::string_view(reinterpret_cast<const char*>(name.data()), name.size()))
              : name.size() == entry_name_.size() && std::memcmp(name.data(), entry_name_.data(), name.size()) == 0;
      if (matches) {
        if (found) {
          if (select_only_file) {
            return fail("ZIP entry '*' requires exactly one file in the archive");
          }
          return fail("ZIP contains duplicate entries with the requested name");
        }
        std::vector<uint8_t> extra(candidate.extra_size);
        if (!read_exact_at(candidate.extra_offset, extra.data(), extra.size())) {
          return false;
        }
        if (!parse_entry_metadata(candidate.header, extra)) {
          return false;
        }
        if (select_only_file) {
          entry_name_.assign(reinterpret_cast<const char*>(name.data()), name.size());
        }
        found = true;
      }
    }

    if (!found) {
      if (select_only_file) {
        return fail("ZIP entry '*' requires exactly one file in the archive");
      }
      return fail("requested ZIP entry was not found");
    }
    return true;
  }

  bool parse_entry_metadata(const std::array<uint8_t, central_directory_header_size>& header,
                            const std::vector<uint8_t>& extra) {
    entry_.flags = read_u16(header.data() + 8);
    entry_.method = read_u16(header.data() + 10);
    entry_.expected_crc32 = read_u32(header.data() + 16);
    const uint32_t compressed_size_32 = read_u32(header.data() + 20);
    const uint32_t uncompressed_size_32 = read_u32(header.data() + 24);
    const uint16_t disk_start_16 = read_u16(header.data() + 34);
    const uint32_t local_header_offset_32 = read_u32(header.data() + 42);
    entry_.compressed_size = compressed_size_32;
    entry_.uncompressed_size = uncompressed_size_32;
    entry_.local_header_offset = local_header_offset_32;
    uint32_t disk_start = disk_start_16;

    const bool needs_zip64 = compressed_size_32 == std::numeric_limits<uint32_t>::max() ||
                             uncompressed_size_32 == std::numeric_limits<uint32_t>::max() ||
                             local_header_offset_32 == std::numeric_limits<uint32_t>::max() ||
                             disk_start_16 == std::numeric_limits<uint16_t>::max();
    if (needs_zip64 && !parse_zip64_extra(extra, compressed_size_32, uncompressed_size_32, local_header_offset_32,
                                          disk_start_16, disk_start)) {
      return false;
    }

    if (disk_start != 0) {
      return fail("multi-disk ZIP archives are not supported");
    }
    return true;
  }

  bool parse_zip64_extra(const std::vector<uint8_t>& extra, uint32_t compressed_size_32, uint32_t uncompressed_size_32,
                         uint32_t local_header_offset_32, uint16_t disk_start_16, uint32_t& disk_start) {
    size_t cursor = 0;
    while (cursor + 4 <= extra.size()) {
      const uint16_t field_id = read_u16(extra.data() + cursor);
      const uint16_t field_size = read_u16(extra.data() + cursor + 2);
      cursor += 4;
      if (field_size > extra.size() - cursor) {
        return fail("ZIP extra field is truncated");
      }
      if (field_id != zip64_extra_field_id) {
        cursor += field_size;
        continue;
      }

      size_t field_cursor = cursor;
      const size_t field_end = cursor + field_size;
      if (uncompressed_size_32 == std::numeric_limits<uint32_t>::max()) {
        if (!read_zip64_u64(extra, field_cursor, field_end, entry_.uncompressed_size)) {
          return false;
        }
      }
      if (compressed_size_32 == std::numeric_limits<uint32_t>::max()) {
        if (!read_zip64_u64(extra, field_cursor, field_end, entry_.compressed_size)) {
          return false;
        }
      }
      if (local_header_offset_32 == std::numeric_limits<uint32_t>::max()) {
        if (!read_zip64_u64(extra, field_cursor, field_end, entry_.local_header_offset)) {
          return false;
        }
      }
      if (disk_start_16 == std::numeric_limits<uint16_t>::max()) {
        if (field_end - field_cursor < 4) {
          return fail("ZIP64 disk number is missing");
        }
        disk_start = read_u32(extra.data() + field_cursor);
      }
      return true;
    }
    return fail("ZIP64 extra field is missing");
  }

  bool read_zip64_u64(const std::vector<uint8_t>& extra, size_t& cursor, size_t end, uint64_t& value) {
    if (end - cursor < 8) {
      return fail("ZIP64 extra field is truncated");
    }
    value = read_u64(extra.data() + cursor);
    cursor += 8;
    return true;
  }

  bool open_entry() {
    if ((entry_.flags & (encrypted_flag | strong_encryption_flag | masked_header_values_flag)) != 0) {
      return fail("encrypted ZIP entries are not supported");
    }
    if (entry_.method != stored_method && entry_.method != deflate_method) {
      return fail("ZIP entry compression method is not supported");
    }
    if (entry_.uncompressed_size > maximum_output_size_) {
      return fail("ZIP entry exceeds the maximum decompressed byte count");
    }
    if (entry_.uncompressed_size != 0 && entry_.compressed_size == 0) {
      return fail("ZIP entry has an invalid compression ratio");
    }
    if (entry_.compressed_size <= std::numeric_limits<uint64_t>::max() / maximum_compression_ratio_ &&
        entry_.uncompressed_size > entry_.compressed_size * maximum_compression_ratio_) {
      return fail("ZIP entry exceeds the maximum compression ratio");
    }
    if (entry_.method == stored_method && entry_.compressed_size != entry_.uncompressed_size) {
      return fail("stored ZIP entry sizes do not match");
    }

    std::array<uint8_t, local_file_header_size> local_header{};
    if (!read_exact_at(entry_.local_header_offset, local_header.data(), local_header.size())) {
      return false;
    }
    if (read_u32(local_header.data()) != local_file_header_signature) {
      return fail("ZIP local file header is invalid");
    }
    const uint16_t local_flags = read_u16(local_header.data() + 6);
    const uint16_t local_method = read_u16(local_header.data() + 8);
    if (local_flags != entry_.flags || local_method != entry_.method) {
      return fail("ZIP local and central directory headers do not match");
    }

    const uint16_t local_name_size = read_u16(local_header.data() + 26);
    const uint16_t local_extra_size = read_u16(local_header.data() + 28);
    std::vector<uint8_t> local_name(local_name_size);
    if (!read_exact_at(entry_.local_header_offset + local_file_header_size, local_name.data(), local_name.size())) {
      return false;
    }
    if (local_name.size() != entry_name_.size() ||
        std::memcmp(local_name.data(), entry_name_.data(), local_name.size()) != 0) {
      return fail("ZIP local entry name does not match the central directory");
    }

    uint64_t data_offset = 0;
    if (!add_within(entry_.local_header_offset,
                    local_file_header_size + static_cast<uint64_t>(local_name_size) + local_extra_size, file_size_,
                    data_offset)) {
      return fail("ZIP local file header is truncated");
    }
    uint64_t data_end = 0;
    if (!add_within(data_offset, entry_.compressed_size, central_directory_offset_, data_end)) {
      return fail("ZIP entry data is outside the archive data region");
    }
    if (!nested_source_ && !seek(data_offset)) {
      return false;
    }

    data_offset_ = data_offset;
    compressed_remaining_ = entry_.compressed_size;
    crc32_ = 0;
    if (entry_.method == deflate_method) {
      const int result = CSV_ZLIB(inflateInit2)(&inflate_stream_, -MAX_WBITS);
      if (result != Z_OK) {
        return fail("failed to initialize ZIP DEFLATE decoder");
      }
      inflate_initialized_ = true;
    }
    return true;
  }

  uint64_t read_stored(uint8_t* output, uint32_t output_capacity) {
    const auto requested = static_cast<uint32_t>(std::min<uint64_t>(output_capacity, compressed_remaining_));
    if (!read_payload(output, requested)) {
      return 0;
    }
    if (!account_output(output, requested)) {
      return 0;
    }
    if (compressed_remaining_ == 0) {
      finish_entry();
    }
    return requested;
  }

  uint64_t read_deflated(uint8_t* output, uint32_t output_capacity) {
    inflate_stream_.next_out = output;
    inflate_stream_.avail_out = output_capacity;
    uint64_t written = 0;

    while (inflate_stream_.avail_out != 0 && status_ == chunk_status::reading) {
      // The final input byte may leave a pending match or end marker in the inflater.
      if (inflate_stream_.avail_in == 0 && compressed_remaining_ != 0 && !fill_inflate_input()) {
        break;
      }

      const uint32_t input_before = inflate_stream_.avail_in;
      const uint32_t output_before = inflate_stream_.avail_out;
      const int result = CSV_ZLIB(inflate)(&inflate_stream_, Z_NO_FLUSH);
      const uint32_t produced = output_before - inflate_stream_.avail_out;
      if (!account_output(output + written, produced)) {
        return 0;
      }
      written += produced;

      if (result == Z_STREAM_END) {
        if (compressed_remaining_ != 0 || inflate_stream_.avail_in != 0) {
          fail("ZIP entry compressed size does not match the DEFLATE stream");
          return 0;
        }
        finish_entry();
        break;
      }
      if (result != Z_OK && result != Z_BUF_ERROR) {
        fail("ZIP DEFLATE stream is invalid");
        return 0;
      }
      if (input_before == inflate_stream_.avail_in && produced == 0) {
        fail(compressed_remaining_ == 0 ? "ZIP DEFLATE stream is truncated" : "ZIP DEFLATE decoder stalled");
        return 0;
      }
    }
    return written;
  }

  bool fill_inflate_input() {
    const size_t requested = static_cast<size_t>(std::min<uint64_t>(input_buffer_.size(), compressed_remaining_));
    if (!read_payload(input_buffer_.data(), requested)) {
      return false;
    }
    inflate_stream_.next_in = input_buffer_.data();
    inflate_stream_.avail_in = static_cast<uint32_t>(requested);
    return true;
  }

  bool read_payload(uint8_t* output, size_t requested) {
    if (requested != 0) {
      const bool complete =
          nested_source_
              ? nested_source_->read_at(file_start_ + data_offset_ + (entry_.compressed_size - compressed_remaining_),
                                        output, requested)
              : std::fread(output, 1, requested, file_) == requested;
      if (!complete) {
        return fail("ZIP entry data is truncated");
      }
    }
    compressed_remaining_ -= requested;
    return true;
  }

  bool account_output(const uint8_t* output, uint32_t length) {
    if (length > maximum_output_size_ - output_size_) {
      return fail("ZIP entry exceeds the maximum decompressed byte count");
    }
    crc32_ = static_cast<uint32_t>(CSV_ZLIB(crc32)(crc32_, output, length));
    output_size_ += length;
    return true;
  }

  void finish_entry() {
    if (output_size_ != entry_.uncompressed_size) {
      fail("ZIP entry decompressed size does not match the central directory");
      return;
    }
    if (crc32_ != entry_.expected_crc32) {
      fail("ZIP entry CRC32 check failed");
      return;
    }
    if (entry_.method == stored_method) {
      // open_entry bounds the stored payload within the enclosing archive.
      verified_range_ = verified_zip_range{file_start_ + data_offset_, output_size_, nullptr};
    }
    close_inflate();
    status_ = chunk_status::done;
  }

  void close_inflate() {
    if (inflate_initialized_) {
      CSV_ZLIB(inflateEnd)(&inflate_stream_);
      inflate_initialized_ = false;
    }
  }

  bool fail(const char* message) {
    if (status_ != chunk_status::error) {
      verified_range_.reset();
      error_ = message;
      status_ = chunk_status::error;
    }
    return false;
  }

  const zip_reader_mode mode_ = zip_reader_mode::directory;
  std::unique_ptr<chunk_read_ahead> ahead_;
  std::atomic<bool> parallel_stopping_{false};
  std::unique_ptr<parallel_deflate> parallel_inflate_;
  std::unique_ptr<zip_read_ahead> parallel_ahead_;
  std::FILE* file_ = nullptr;
  std::shared_ptr<zip_byte_source> nested_source_;
  std::string entry_name_;
  std::string error_;
  zip_entry_metadata entry_;
  zip_directory directory_;
  zip_directory_entry directory_entry_;
  std::shared_ptr<zip_deflated_source> verifying_source_;
  std::optional<verified_zip_range> verified_range_;
  chunk_status status_ = chunk_status::reading;
  uint64_t file_start_ = 0;
  uint64_t file_size_ = 0;
  uint64_t central_directory_offset_ = 0;
  uint64_t data_offset_ = 0;
  uint64_t compressed_remaining_ = 0;
  uint64_t output_size_ = 0;
  uint64_t maximum_output_size_ = 0;
  uint32_t maximum_compression_ratio_ = 0;
  uint32_t crc32_ = 0;
  csv_zlib_stream inflate_stream_{};
  bool inflate_initialized_ = false;
  std::array<uint8_t, inflate_input_size> input_buffer_{};
};

} // namespace csv_native

CSV_EXPORT void* csv_zip_reader_create(const char* path, const uint8_t* entry_name, uint64_t entry_name_len,
                                       uint64_t maximum_output_size, uint32_t maximum_compression_ratio) {
  if (entry_name_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }
  return new (std::nothrow) csv_native::zip_reader({.path = path}, entry_name, static_cast<size_t>(entry_name_len),
                                                   maximum_output_size, maximum_compression_ratio);
}

CSV_EXPORT void csv_zip_reader_destroy(void* reader) { delete static_cast<csv_native::zip_reader*>(reader); }

CSV_EXPORT void* csv_zip_directory_open(const char* path) {
  return new (std::nothrow) csv_native::zip_reader({.path = path});
}

CSV_EXPORT bool csv_zip_reader_verify_stored_archive(void* reader) {
  return reader != nullptr && static_cast<csv_native::zip_reader*>(reader)->verify_stored_archive();
}

CSV_EXPORT int csv_zip_reader_verify_nested_archive(void* reader) {
  return static_cast<int>(reader == nullptr ? csv_native::chunk_status::error
                                            : static_cast<csv_native::zip_reader*>(reader)->verify_nested_archive());
}

CSV_EXPORT void* csv_zip_reader_create_nested(void* parent, const uint8_t* entry_name, uint64_t entry_name_len,
                                              uint64_t maximum_output_size, uint32_t maximum_compression_ratio) {
  if (parent == nullptr || entry_name_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }
  return new (std::nothrow)
      csv_native::zip_reader({.parent = static_cast<csv_native::zip_reader*>(parent)}, entry_name,
                             static_cast<size_t>(entry_name_len), maximum_output_size, maximum_compression_ratio);
}

CSV_EXPORT void* csv_zip_directory_open_nested(void* parent) {
  if (parent == nullptr) {
    return nullptr;
  }
  return new (std::nothrow) csv_native::zip_reader({.parent = static_cast<csv_native::zip_reader*>(parent)});
}

CSV_EXPORT const char* csv_zip_directory_next(void* reader, uint32_t* length) {
  if (reader == nullptr || length == nullptr) {
    return nullptr;
  }
  const auto name = static_cast<csv_native::zip_reader*>(reader)->next_directory_name();
  *length = static_cast<uint32_t>(name.size());
  return name.data();
}

CSV_EXPORT const char* csv_zip_reader_entry_name(void* reader, uint32_t* length) {
  if (reader == nullptr || length == nullptr) {
    return nullptr;
  }
  const auto name = static_cast<csv_native::zip_reader*>(reader)->entry_name();
  *length = static_cast<uint32_t>(name.size());
  return name.data();
}

CSV_EXPORT void csv_zip_reader_enable_read_ahead(void* reader, uint32_t chunk_size) {
  if (reader != nullptr) {
    static_cast<csv_native::zip_reader*>(reader)->enable_read_ahead(chunk_size);
  }
}

CSV_EXPORT bool csv_zip_reader_can_read_parallel(void* reader, uint32_t capacity) {
  return reader != nullptr && static_cast<csv_native::zip_reader*>(reader)->can_read_parallel(capacity);
}

CSV_EXPORT bool csv_zip_reader_start_parallel(void* reader, uint8_t* first, uint8_t* second, uint8_t* third,
                                              uint32_t capacity) {
  return reader != nullptr &&
         static_cast<csv_native::zip_reader*>(reader)->start_parallel(capacity, {first, second, third});
}

CSV_EXPORT uint64_t csv_zip_reader_read(void* reader, uint8_t* output, uint64_t output_capacity) {
  if (reader == nullptr) {
    return 0;
  }
  return static_cast<csv_native::zip_reader*>(reader)->read(output, output_capacity);
}

CSV_EXPORT int csv_zip_reader_status(void* reader) {
  if (reader == nullptr) {
    return 2;
  }
  return static_cast<int>(static_cast<csv_native::zip_reader*>(reader)->status());
}

CSV_EXPORT const char* csv_zip_reader_last_error(void* reader) {
  if (reader == nullptr) {
    return "ZIP reader is null";
  }
  return static_cast<csv_native::zip_reader*>(reader)->last_error();
}
