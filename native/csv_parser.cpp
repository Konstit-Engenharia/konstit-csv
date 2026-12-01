#include "csv_field_offsets.hpp"
#include "field_copy.hpp"
#include "field_transforms.hpp"
#include "regex.hpp"
#include <ankerl/unordered_dense.h>
#include <hwy/highway.h>

#include <algorithm>
#include <array>
#include <bit>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <new>
#include <optional>
#include <pthread.h>
#include <span>
#include <string>
#include <string_view>
#include <type_traits>
#include <vector>

#if defined(__aarch64__)
#include <arm_neon.h>
#endif

#if defined(_WIN32)
#define CSV_EXPORT extern "C" __declspec(dllexport)
#else
#define CSV_EXPORT extern "C" __attribute__((visibility("default")))
#endif

namespace csv_native {

namespace hn = hwy::HWY_NAMESPACE;

// Internal prepared-count ABI reserves UINT64_MAX, outside JavaScript's safe count range, for errors.
constexpr uint64_t prepared_count_error = std::numeric_limits<uint64_t>::max();

enum class csv_encoding : int {
  utf8 = 0,
  latin1 = 1,
};

enum class batch_layout { utf8, latin1, latin1_quoted_spans, latin1_cleanup };

// Shared with the private row materializer in src/latin1-rows.ts.
enum row_storage : uint8_t { packed = 0, quoted_span = 1, packed_utf8 = 2 };
constexpr size_t max_fast_record_fields = 64;
constexpr size_t max_fast_record_bytes = std::numeric_limits<uint16_t>::max();
using record_field_ends = std::array<uint16_t, max_fast_record_fields>;

enum class output_mode {
  batch,
  count,
};

enum class quoted_record_output { all_fields, projection };

enum class row_filter_kind : uint8_t {
  none = 0,
  equals = 1,
  in = 2,
  starts_with = 3,
  regex = 4,
  neq = 5,
  noin = 6,
  all_of = 7,
  any_of = 8,
  negate = 9,
};

enum class filter_truth : uint8_t {
  unknown,
  false_value,
  true_value,
};

bool is_boolean_operator(row_filter_kind kind) {
  return kind == row_filter_kind::all_of || kind == row_filter_kind::any_of || kind == row_filter_kind::negate;
}

struct row_filter {
  bool enabled = false;
  row_filter_kind kind = row_filter_kind::none;
  uint32_t column = 0;
  const uint8_t* value = nullptr;
  size_t value_len = 0;
  const uint8_t* values_data = nullptr;
  const uint32_t* value_offsets = nullptr;
  size_t value_count = 0;
};

struct contiguous_record_run {
  std::string_view bytes;

  size_t append(std::string& output, std::string_view record) {
    if (bytes.empty() || bytes.data() + bytes.size() != record.data()) {
      flush(output);
      bytes = record;
      return output.size();
    }
    const size_t start = output.size() + bytes.size();
    bytes = {bytes.data(), bytes.size() + record.size()};
    return start;
  }

  void flush(std::string& output) {
    if (!bytes.empty()) {
      output.append(bytes);
      bytes = {};
    }
  }
};

struct csv_batch {
  explicit csv_batch(bool compact_offsets = false) : field_offsets(compact_offsets) {}

  std::vector<uint64_t> row_offsets{0};
  csv_field_offsets field_offsets;
  std::vector<uint8_t> quoted_rows;
  std::string data;
  // Accepted LF records can stay in the current input span until a run is complete.
  contiguous_record_run quoted_run;
  size_t input_bytes = 0;

  size_t capacity_bytes() const {
    return data.capacity() + 1 + row_offsets.capacity() * sizeof(uint64_t) + field_offsets.capacity_bytes() +
           quoted_rows.capacity();
  }

  void clear() {
    row_offsets.resize(1);
    field_offsets.truncate(1);
    quoted_rows.clear();
    data.clear();
    quoted_run = {};
  }

  void reserve(size_t input_len, csv_encoding encoding) {
    const size_t data_capacity = encoding == csv_encoding::latin1 ? input_len * 2 : input_len;
    data.reserve(data_capacity);
    field_offsets.reserve((input_len / 6) + 32);
    row_offsets.reserve((input_len / 160) + 32);
  }

  void reserve_fixed(size_t input_len, csv_encoding encoding, uint32_t fixed_columns) {
    const size_t data_capacity = encoding == csv_encoding::latin1 ? input_len * 2 : input_len;
    data.reserve(data_capacity);
    const size_t rows_hint = (input_len / 160) + 32;
    field_offsets.reserve(rows_hint * static_cast<size_t>(fixed_columns) + 1);
    row_offsets.reserve(rows_hint + 1);
  }

  // In a field batch, the last row offset is the boundary of published rows.
  size_t committed_field_count() const { return row_offsets.back(); }

  void truncate_pending_fields() {
    const size_t committed = committed_field_count();
    data.resize(field_offsets[committed]);
    field_offsets.truncate(committed + 1);
  }
};

struct raw_record_output {
  csv_batch& batch;
  contiguous_record_run run;

  void append(std::string_view record, size_t field_count) {
    run.append(batch.data, record);
    // Raw batches store cumulative physical field counts and one byte boundary per record.
    batch.row_offsets.push_back(batch.row_offsets.back() + field_count);
    batch.field_offsets.push_back(batch.field_offsets.back() + record.size());
  }

  void flush() { run.flush(batch.data); }
};

struct csv_split_offsets_batch {
  std::vector<uint64_t> offsets;
};

class deferred_row_fields {
public:
  void append(std::string& value) {
    // The scanner clears its field after storing it and can use the slot's buffer for the next field.
    note_capacity(value.capacity());
    next_slot().swap(value);
  }

  void append(std::string_view value) {
    auto& slot = next_slot();
    slot.assign(value);
    note_capacity(slot.capacity());
  }

  std::span<const std::string> active() const { return std::span(slots_).first(used_); }

  void reset(size_t reserve_fields = 0) {
    if (slots_.capacity() > retained_slots_) {
      std::vector<std::string>().swap(slots_);
      largest_capacity_ = 0;
      retained_slots_ = retention_budget / sizeof(std::string);
    }
    used_ = 0;
    slots_.reserve(reserve_fields);
  }

private:
  std::string& next_slot() {
    if (used_ == slots_.size())
      slots_.emplace_back();
    return slots_[used_++];
  }

  void note_capacity(size_t capacity) {
    if (capacity > largest_capacity_) {
      largest_capacity_ = capacity;
      // Charge every slot at the largest buffer size. Only a new high triggers this calculation.
      retained_slots_ = retention_budget / (sizeof(std::string) + capacity + 1);
    }
  }

  static constexpr size_t retention_budget = 256 * 1024;
  std::vector<std::string> slots_;
  size_t used_ = 0;
  size_t largest_capacity_ = 0;
  size_t retained_slots_ = retention_budget / sizeof(std::string);
};

enum class field_owner : uint8_t { parser, batch };

class partial_csv_row {
public:
  std::string field;
  deferred_row_fields deferred_fields;
  std::vector<std::string> projected_fields;
  field_owner active_field_owner = field_owner::parser;
  field_owner unprojected_fields_owner = field_owner::batch;

  void clear_active_field() {
    field.clear();
    active_field_owner = field_owner::parser;
  }

  void clear_completed_fields(field_owner next_unprojected_owner) {
    deferred_fields.reset();
    for (auto& value : projected_fields) {
      value.clear();
    }
    discard_packed_prefix();
    unprojected_fields_owner = next_unprojected_owner;
  }

  // A packed prefix from previous writes can coexist with a suffix in the current batch.
  bool has_packed_prefix() const { return !prefix_offsets_.empty(); }

  void append_to_prefix(std::string_view value) {
    prefix_data_.append(value);
    prefix_offsets_.push_back(prefix_data_.size());
  }

  void spill_packed_fields(const csv_batch& batch) {
    const size_t first = batch.committed_field_count();
    const auto& offsets = batch.field_offsets;
    if (first + 1 == offsets.size()) {
      return;
    }
    const size_t start = offsets[first];
    const size_t prefix_size = prefix_data_.size();
    prefix_data_.append(batch.data.data() + start, offsets.back() - start);
    for (size_t index = first + 1; index < offsets.size(); ++index) {
      prefix_offsets_.push_back(prefix_size + (offsets[index] - start));
    }
  }

  void spill_unprojected_fields(const csv_batch& batch) {
    const size_t first = batch.committed_field_count();
    const size_t end = batch.field_offsets.size() - 1;
    deferred_fields.reset(end - first);
    for (size_t index = first; index < end; ++index) {
      const size_t start = batch.field_offsets[index];
      deferred_fields.append(std::string_view(batch.data.data() + start, batch.field_offsets[index + 1] - start));
    }
    unprojected_fields_owner = field_owner::parser;
  }

  void spill_active_field(const csv_batch& batch) {
    if (active_field_owner == field_owner::batch) {
      const size_t start = batch.field_offsets.back();
      field.assign(batch.data.data() + start, batch.data.size() - start);
      active_field_owner = field_owner::parser;
    }
  }

  void restore_packed_prefix(csv_batch& batch) {
    if (!has_packed_prefix()) {
      return;
    }
    // A row carried from an earlier write is the first row in this batch.
    batch.data.insert(0, prefix_data_);
    auto& offsets = batch.field_offsets.widen();
    for (size_t index = 1; index < offsets.size(); ++index) {
      offsets[index] += prefix_data_.size();
    }
    offsets.insert(offsets.begin() + 1, prefix_offsets_.begin(), prefix_offsets_.end());
    discard_packed_prefix();
  }

  template <typename Visit> void visit_packed_fields(Visit&& visit) const {
    size_t start = 0;
    for (size_t index = 0; index < prefix_offsets_.size(); ++index) {
      const size_t end = prefix_offsets_[index];
      visit(index, std::string_view(prefix_data_.data() + start, end - start));
      start = end;
    }
  }

  void discard_packed_prefix() {
    if (has_packed_prefix()) {
      prefix_data_.clear();
      prefix_offsets_.clear();
    }
  }

private:
  std::string prefix_data_;
  std::vector<size_t> prefix_offsets_;
};

constexpr size_t npos = std::numeric_limits<size_t>::max();
constexpr unsigned record_fast_path_miss_limit = 4;
constexpr uint32_t max_column_index = 2024;
constexpr uint64_t max_projection_length = 2024;
constexpr uint16_t no_selected_output = std::numeric_limits<uint16_t>::max();
static_assert(max_projection_length <= no_selected_output);
constexpr uint64_t max_filter_count = 2024;
constexpr uint64_t max_filter_program_length = 4096;
constexpr uint64_t max_regex_filter_count = 32;

constexpr bool is_record_terminator(uint8_t byte, bool lf_only = false) {
  return byte == '\n' || (!lf_only && byte == '\r');
}

constexpr bool is_quoted_field_terminator(uint8_t byte, uint8_t delimiter, bool lf_only = false) {
  return byte == delimiter || is_record_terminator(byte, lf_only);
}

enum class csv_quote_transition { escaped, closed, invalid };
enum class csv_eof_action { none, finish_record, unterminated_quote };

class csv_record_state {
  // Field start after a delimiter already has record data. After CR is the
  // start of a new record with one optional LF still to consume.
  enum class phase : uint8_t { record_start, after_cr, field_start, unquoted, quoted, quote_pending };
  phase phase_ = phase::record_start;

public:
  bool has_record_data() const { return phase_ >= phase::field_start; }
  bool at_field_start() const { return phase_ <= phase::field_start; }
  bool in_quotes() const { return phase_ >= phase::quoted; }
  bool in_quoted_text() const { return phase_ == phase::quoted; }
  bool quote_pending() const { return phase_ == phase::quote_pending; }
  bool after_cr() const { return phase_ == phase::after_cr; }

  void consume_unquoted_span(bool ends_with_delimiter = false) {
    phase_ = ends_with_delimiter ? phase::field_start : phase::unquoted;
  }
  void start_next_field() { phase_ = phase::field_start; }
  void open_quote() { phase_ = phase::quoted; }
  void defer_quote() { phase_ = phase::quote_pending; }

  csv_quote_transition resolve_quote(uint8_t next, uint8_t delimiter, bool strict = false, bool lf_only = false) {
    if (next == '"') {
      phase_ = phase::quoted;
      return csv_quote_transition::escaped;
    }
    if (strict && !is_quoted_field_terminator(next, delimiter, lf_only)) {
      return csv_quote_transition::invalid;
    }
    phase_ = phase::unquoted;
    return csv_quote_transition::closed;
  }

  bool resolve_cr(uint8_t next) {
    phase_ = phase::record_start;
    return next == '\n';
  }

  void finish_record(uint8_t terminator) { phase_ = terminator == '\r' ? phase::after_cr : phase::record_start; }

  csv_eof_action at_eof(bool strict) const {
    if (strict && in_quoted_text()) {
      return csv_eof_action::unterminated_quote;
    }
    return has_record_data() ? csv_eof_action::finish_record : csv_eof_action::none;
  }
};

struct csv_row_counter {
  uint64_t& emitted_rows;
  size_t& current_column;

  bool operator()(uint64_t) const {
    ++emitted_rows;
    current_column = 0;
    return true;
  }

  void add_plain_lf_rows(uint64_t count) const {
    emitted_rows += count;
    if (count != 0) {
      current_column = 0;
    }
  }
};

template <bool defer_crlf, bool count_plain_lf_blocks = false, typename OnRowEnd>
HWY_ATTR bool scan_csv_row_ends(const uint8_t* data, size_t len, uint8_t delimiter, uint64_t base_offset,
                                csv_record_state& state, OnRowEnd&& on_row_end, size_t* column = nullptr) {
  // BitsFromMask exposes one bit per lane in a uint64_t, so keep blocks at most 64 bytes wide.
  const hn::CappedTag<uint8_t, 64> du8;
  const size_t lanes = hn::Lanes(du8);
  const auto quote_v = hn::Set(du8, static_cast<uint8_t>('"'));
  const auto lf_v = hn::Set(du8, static_cast<uint8_t>('\n'));
  const auto cr_v = hn::Set(du8, static_cast<uint8_t>('\r'));

  for (size_t block_start = 0; block_start < len; block_start += lanes) {
    const size_t block_size = std::min(lanes, len - block_start);
    const auto bytes =
        block_size == lanes ? hn::LoadU(du8, data + block_start) : hn::LoadN(du8, data + block_start, block_size);
    const auto quote_mask = hn::Eq(bytes, quote_v);
    const auto lf_mask = hn::Eq(bytes, lf_v);
    const auto cr_mask = hn::Eq(bytes, cr_v);
    const auto row_end_mask = hn::Or(lf_mask, cr_mask);
    // Only quotes and record terminators need individual state transitions.
    const auto special_mask = hn::Or(quote_mask, row_end_mask);
    const uint64_t valid_bits =
        block_size == 64 ? std::numeric_limits<uint64_t>::max() : (uint64_t{1} << block_size) - 1;
    const uint64_t quote_bits = hn::BitsFromMask(du8, quote_mask) & valid_bits;
    const uint64_t special_bits = hn::BitsFromMask(du8, special_mask) & valid_bits;
    uint64_t delimiters = 0;
    if (column != nullptr) {
      delimiters = hn::BitsFromMask(du8, hn::Eq(bytes, hn::Set(du8, delimiter))) & valid_bits;
    }

    if constexpr (count_plain_lf_blocks) {
      if (!state.in_quotes() && !state.after_cr() && quote_bits == 0 && hn::AllFalse(du8, cr_mask)) {
        on_row_end.add_plain_lf_rows(static_cast<uint64_t>(hn::CountTrue(du8, lf_mask)));
        const uint8_t last = data[block_start + block_size - 1];
        if (last == '\n') {
          state.finish_record(last);
        } else {
          state.consume_unquoted_span(last == delimiter);
        }
        continue;
      }
    }

    size_t cursor = 0;

    while (cursor < block_size) {
      if (state.in_quotes()) {
        if (!state.quote_pending()) {
          const uint64_t candidates = quote_bits & (std::numeric_limits<uint64_t>::max() << cursor);
          if (candidates == 0) {
            break;
          }
          cursor = hwy::Num0BitsBelowLS1Bit_Nonzero64(candidates) + 1;
          state.defer_quote();
          continue;
        }
        if (state.resolve_quote(data[block_start + cursor], delimiter) == csv_quote_transition::escaped) {
          ++cursor;
          continue;
        }
      }

      if (state.after_cr()) {
        const bool crlf = state.resolve_cr(data[block_start + cursor]);
        if constexpr (defer_crlf) {
          // The cursor is just after CR, including when CR ended the preceding input span.
          const uint64_t row_end = base_offset + block_start + cursor + crlf;
          if (!on_row_end(row_end)) {
            return false;
          }
        }
        if (crlf) {
          ++cursor;
          continue;
        }
      }

      const uint64_t candidates = special_bits & (std::numeric_limits<uint64_t>::max() << cursor);
      if (column != nullptr) {
        // With no event left, the mask covers the rest of the block.
        const uint64_t before_event = (candidates & -candidates) - 1;
        *column += std::popcount((delimiters & before_event) >> cursor);
      }
      if (candidates == 0) {
        state.consume_unquoted_span(data[block_start + block_size - 1] == delimiter);
        cursor = block_size;
        continue;
      }

      const size_t event = hwy::Num0BitsBelowLS1Bit_Nonzero64(candidates);
      const uint8_t byte = data[block_start + event];
      if (byte == '"') {
        const bool field_start = event == cursor ? state.at_field_start() : data[block_start + event - 1] == delimiter;
        if (field_start) {
          state.open_quote();
        } else {
          state.consume_unquoted_span();
        }
        cursor = event + 1;
        continue;
      }
      cursor = event + 1;
      state.finish_record(byte);
      if constexpr (defer_crlf) {
        // Safe file splits must include a following LF instead of landing inside a CRLF pair.
        if (state.after_cr()) {
          continue;
        }
      }
      const uint64_t row_end = base_offset + block_start + event + 1;
      if (!on_row_end(row_end)) {
        return false;
      }
    }
  }

  return true;
}

HWY_ATTR uint64_t count_trusted_newlines(const uint8_t* data, size_t len) {
  if (data == nullptr || len == 0) {
    return 0;
  }

  const hn::ScalableTag<uint8_t> du8;
  const size_t lanes = hn::Lanes(du8);
  const auto newline = hn::Set(du8, static_cast<uint8_t>('\n'));
  uint64_t rows = 0;
  size_t i = 0;
  for (; i + lanes <= len; i += lanes) {
    const auto bytes = hn::LoadU(du8, data + i);
    rows += static_cast<uint64_t>(hn::CountTrue(du8, hn::Eq(bytes, newline)));
  }
  for (; i < len; ++i) {
    rows += data[i] == '\n' ? 1 : 0;
  }
  if (data[len - 1] != '\n' && data[len - 1] != '\r') {
    ++rows;
  }
  return rows;
}

std::unique_ptr<csv_split_offsets_batch> find_csv_safe_split_offsets(const char* path, size_t shard_count,
                                                                     uint8_t delimiter, bool strip_utf8_bom) {
  if (path == nullptr || path[0] == '\0' || shard_count == 0 || delimiter == 0 || delimiter == '\n' ||
      delimiter == '\r' || delimiter == '"') {
    return nullptr;
  }

  const std::unique_ptr<std::FILE, decltype(&std::fclose)> file(std::fopen(path, "rb"), std::fclose);
  if (!file) {
    return nullptr;
  }

  if (std::fseek(file.get(), 0, SEEK_END) != 0) {
    return nullptr;
  }
  const int64_t size_long = std::ftell(file.get());
  if (size_long < 0) {
    return nullptr;
  }
  const uint64_t file_size = static_cast<uint64_t>(size_long);
  auto batch = std::make_unique<csv_split_offsets_batch>();
  batch->offsets.push_back(0);
  if (file_size == 0) {
    return batch;
  }
  if (shard_count == 1) {
    batch->offsets.push_back(file_size);
    return batch;
  }
  if (std::fseek(file.get(), 0, SEEK_SET) != 0) {
    return nullptr;
  }

  std::vector<uint8_t> buffer(8 * 1024 * 1024);
  uint64_t target = file_size / shard_count;
  uint64_t absolute = 0;
  csv_record_state state;
  const auto on_row_end = [&](uint64_t row_end) {
    if (row_end < target) {
      return true;
    }
    batch->offsets.push_back(row_end);
    if (row_end >= file_size) {
      target = file_size;
      return false;
    }
    // Jump to the first partition target strictly after this record. Several
    // targets can land inside one record, even at the same byte.
    const auto index = (static_cast<__uint128_t>(row_end + 1) * shard_count + file_size - 1) / file_size;
    target = static_cast<uint64_t>((index * file_size) / shard_count);
    return index < shard_count;
  };

  while (target < file_size && absolute < file_size) {
    const size_t to_read = static_cast<size_t>(std::min<uint64_t>(buffer.size(), file_size - absolute));
    const size_t bytes_read = std::fread(buffer.data(), 1, to_read, file.get());
    if (bytes_read != to_read) {
      return nullptr;
    }
    const size_t bom = strip_utf8_bom && absolute == 0 && bytes_read >= 3 && buffer[0] == 0xef && buffer[1] == 0xbb &&
                               buffer[2] == 0xbf
                           ? 3
                           : 0;
    if (!scan_csv_row_ends<true>(buffer.data() + bom, bytes_read - bom, delimiter, absolute + bom, state, on_row_end)) {
      break;
    }
    absolute += static_cast<uint64_t>(bytes_read);
  }

  // EOF is the final boundary, including when a CR is pending or the last record has no terminator.
  if (batch->offsets.back() != file_size) {
    batch->offsets.push_back(file_size);
  }
  return batch;
}

bool quoted_record_may_need_trim(const uint8_t* data, size_t len) {
  // A space or control byte beside a quote may require per-field trimming.
  // The first opening quote and the final LF are syntax.
  uint8_t edge_space = 0;
  for (size_t i = 1; i + 1 < len; ++i) {
    edge_space |= (data[i] <= ' ') & ((data[i - 1] == '"') | (data[i + 1] == '"'));
  }
  return edge_space != 0;
}

void append_latin1_mixed_block(std::string& out, const uint8_t* data, size_t len, uint64_t high_bytes) {
  const size_t start = out.size();
  // Each high byte adds exactly one byte to the UTF-8 result.
  const size_t end = start + len + static_cast<size_t>(std::popcount(high_bytes));
  out.resize_and_overwrite(end, [=](char* output, size_t) noexcept {
    const auto* input = reinterpret_cast<const char*>(data);
    char* cursor = output + start;
    size_t copied = 0;
    for (uint64_t bits = high_bytes; bits != 0; bits &= bits - 1) {
      const auto next = static_cast<size_t>(std::countr_zero(bits));
      const size_t ascii = next - copied;
      copy_field_bytes(cursor, input + copied, ascii);
      cursor += ascii;
      const uint8_t byte = data[next];
      *cursor++ = static_cast<char>(0xC0 | (byte >> 6));
      *cursor++ = static_cast<char>(0x80 | (byte & 0x3F));
      copied = next + 1;
    }
    copy_field_bytes(cursor, input + copied, len - copied);
    return end;
  });
}

HWY_ATTR void append_latin1(std::string& out, const uint8_t* data, size_t len) {
  const hn::CappedTag<uint8_t, 64> du8;
  const size_t lanes = hn::Lanes(du8);
  const auto limit = hn::Set(du8, static_cast<uint8_t>(0x80));
  const auto leading_bits = hn::Set(du8, static_cast<uint8_t>(0xC0));
  const auto trailing_mask = hn::Set(du8, static_cast<uint8_t>(0x3F));
  const auto trailing_bits = hn::Set(du8, static_cast<uint8_t>(0x80));
  const size_t tail = len % lanes;
  const size_t full_bytes = len - tail;

  for (size_t i = 0; i < full_bytes; i += lanes) {
    const auto bytes = hn::LoadU(du8, data + i);
    const auto ascii = hn::Lt(bytes, limit);
    if (hn::AllTrue(du8, ascii)) {
      out.append(reinterpret_cast<const char*>(data + i), lanes);
      continue;
    }
    if (hn::AllFalse(du8, ascii)) {
      const auto leading = hn::Or(hn::ShiftRight<6>(bytes), leading_bits);
      const auto trailing = hn::Or(hn::And(bytes, trailing_mask), trailing_bits);
      const size_t offset = out.size();
      const size_t end = offset + lanes * 2;
      out.resize_and_overwrite(end, [&](char* output, size_t) HWY_ATTR noexcept {
        hn::StoreInterleaved2(leading, trailing, du8, reinterpret_cast<uint8_t*>(output + offset));
        return end;
      });
      continue;
    }
    append_latin1_mixed_block(out, data + i, lanes, hn::BitsFromMask(du8, hn::Not(ascii)));
  }

  if (tail != 0) {
    const auto* tail_data = data + full_bytes;
    // LoadN zero-fills inactive lanes, which cannot match the high-byte mask.
    const auto bytes = hn::LoadN(du8, tail_data, tail);
    const uint64_t high_bytes = hn::BitsFromMask(du8, hn::Ge(bytes, limit));
    if (high_bytes == 0) {
      out.append(reinterpret_cast<const char*>(tail_data), tail);
    } else {
      append_latin1_mixed_block(out, tail_data, tail, high_bytes);
    }
  }
}

HWY_ATTR size_t find_byte_simd(const uint8_t* data, size_t len, uint8_t needle) {
  const hn::ScalableTag<uint8_t> du8;
  const size_t lanes = hn::Lanes(du8);
  const auto wanted = hn::Set(du8, needle);
  size_t i = 0;

  while (i + lanes <= len) {
    const auto bytes = hn::LoadU(du8, data + i);
    const intptr_t found = hn::FindFirstTrue(du8, hn::Eq(bytes, wanted));
    if (found >= 0) {
      return i + static_cast<size_t>(found);
    }
    i += lanes;
  }

  for (; i < len; ++i) {
    if (data[i] == needle) {
      return i;
    }
  }
  return npos;
}

template <bool lf_only = false>
HWY_ATTR size_t find_plain_special_simd(const uint8_t* data, size_t len, uint8_t delimiter) {
  const hn::ScalableTag<uint8_t> du8;
  const size_t lanes = hn::Lanes(du8);
  const auto delimiter_v = hn::Set(du8, delimiter);
  const auto lf_v = hn::Set(du8, static_cast<uint8_t>('\n'));
  const auto cr_v = hn::Set(du8, static_cast<uint8_t>('\r'));
  size_t i = 0;

  while (i + lanes <= len) {
    const auto bytes = hn::LoadU(du8, data + i);
    const auto delimiter_mask = hn::Eq(bytes, delimiter_v);
    auto newline_mask = hn::Eq(bytes, lf_v);
    if constexpr (!lf_only) {
      newline_mask = hn::Or(newline_mask, hn::Eq(bytes, cr_v));
    }
    const intptr_t found = hn::FindFirstTrue(du8, hn::Or(delimiter_mask, newline_mask));
    if (found >= 0) {
      return i + static_cast<size_t>(found);
    }
    i += lanes;
  }

  for (; i < len; ++i) {
    const uint8_t byte = data[i];
    if (byte == delimiter || byte == '\n' || (!lf_only && byte == '\r')) {
      return i;
    }
  }
  return npos;
}

HWY_ATTR size_t find_strict_plain_special_simd(const uint8_t* data, size_t len, uint8_t delimiter) {
  const hn::ScalableTag<uint8_t> du8;
  const size_t lanes = hn::Lanes(du8);
  const auto delimiter_v = hn::Set(du8, delimiter);
  const auto quote_v = hn::Set(du8, static_cast<uint8_t>('"'));
  const auto lf_v = hn::Set(du8, static_cast<uint8_t>('\n'));
  const auto cr_v = hn::Set(du8, static_cast<uint8_t>('\r'));
  size_t i = 0;

  while (i + lanes <= len) {
    const auto bytes = hn::LoadU(du8, data + i);
    const auto delimiter_mask = hn::Eq(bytes, delimiter_v);
    const auto quote_mask = hn::Eq(bytes, quote_v);
    const auto newline_mask = hn::Or(hn::Eq(bytes, lf_v), hn::Eq(bytes, cr_v));
    const intptr_t found = hn::FindFirstTrue(du8, hn::Or(hn::Or(delimiter_mask, quote_mask), newline_mask));
    if (found >= 0) {
      return i + static_cast<size_t>(found);
    }
    i += lanes;
  }

  for (; i < len; ++i) {
    const uint8_t byte = data[i];
    if (byte == delimiter || byte == '"' || byte == '\n' || byte == '\r') {
      return i;
    }
  }
  return npos;
}

uint64_t clear_mask_bits_through(uint64_t bits, size_t lane) {
  if (lane >= 63) {
    return 0;
  }
  return bits & (~0ull << (lane + 1));
}

class csv_parser {
public:
  csv_parser(csv_encoding encoding, uint8_t delimiter, batch_layout layout = batch_layout::utf8,
             uint32_t fixed_columns = 0, bool quotes = true, bool lf_only = false)
      : encoding_(encoding), delimiter_(delimiter), layout_(layout), quotes_(quotes), lf_only_(lf_only),
        fixed_columns_(fixed_columns) {}

  void set_row_selection(uint64_t skip, uint64_t limit, bool capture_header) {
    initial_skip_ = skip;
    rows_to_skip_ = skip;
    initial_limit_ = limit;
    rows_left_ = limit;
    capture_header_ = capture_header;
  }

  bool limit_reached() const { return rows_left_ == 0; }

  csv_batch* take_skipped_header() { return capturing_header() ? nullptr : skipped_header_.release(); }
  uint64_t physical_rows() const { return physical_rows_; }
  uint64_t schema_rows() const { return physical_rows_ - empty_rows_; }
  uint64_t header_record() const { return header_record_; }
  void set_skip_empty_lines() { skip_empty_lines_ = true; }
  bool has_pending_record() const { return record_.has_record_data() || skip_state_.has_record_data(); }
  void set_validation(bool strict, bool capture_header, uint64_t max_record_bytes) {
    strict_quote_syntax_ = strict;
    capture_physical_header_ = capture_header;
    max_record_bytes_ = max_record_bytes;
  }
  uint64_t skipped_rows() const { return initial_skip_ - rows_to_skip_; }

  bool add_transform(uint32_t column, uint32_t kind, std::optional<std::string_view> default_value = std::nullopt) {
    return !configuration_initialized_ && column <= max_column_index && transforms_.add(column, kind, default_value);
  }
  bool add_transform_pair(uint32_t column, std::string_view key, std::string_view value) {
    return !configuration_initialized_ && transforms_.add_pair(column, key, value, error_);
  }

  void enable_transformed_quoted_spans() {
    transformed_quoted_spans_ = prepared_quoted_records_ && transform_matched_rows_ && filters_.empty();
  }

  bool prepare_configuration(const uint32_t* selected_columns, size_t selected_columns_len,
                             std::vector<row_filter> filters, const uint8_t* values_data, size_t values_data_len,
                             const uint32_t* value_offsets, size_t total_value_count) {
    if (configuration_initialized_) {
      set_error("prepared configuration requires a new or reset parser");
      return false;
    }

    // Keep every pointer in the prepared filters and projection owned by this
    // parser. The caller's FFI buffers may be released as soon as preparation ends.
    owned_selected_columns_.resize(std::max<size_t>(selected_columns_len, 1));
    if (selected_columns_len != 0) {
      std::copy_n(selected_columns, selected_columns_len, owned_selected_columns_.begin());
    }
    owned_filter_values_.resize(std::max<size_t>(values_data_len, 1));
    if (values_data_len != 0) {
      std::copy_n(values_data, values_data_len, owned_filter_values_.begin());
    }
    owned_filter_offsets_.assign(value_offsets, value_offsets + total_value_count + 1);
    for (auto& filter : filters) {
      if (is_boolean_operator(filter.kind)) {
        continue;
      }
      if (filter.kind == row_filter_kind::in || filter.kind == row_filter_kind::noin) {
        const auto first_value = filter.value_offsets - value_offsets;
        filter.values_data = owned_filter_values_.data();
        filter.value_offsets = owned_filter_offsets_.data() + first_value;
      } else {
        const auto start = filter.value == nullptr ? 0 : filter.value - values_data;
        filter.value = owned_filter_values_.data() + start;
      }
    }

    mode_ = output_mode::batch;
    transform_matched_rows_ = !transforms_.empty();
    pending_row_.unprojected_fields_owner = transform_matched_rows_ ? field_owner::parser : field_owner::batch;
    allow_direct_projection_ = !transform_matched_rows_;
    if (!configure(selected_columns == nullptr ? nullptr : owned_selected_columns_.data(), selected_columns_len,
                   filters.data(), filters.size())) {
      return false;
    }
    prepared_configuration_ = true;
    prepared_direct_projection_ = direct_projection_;
    if (encoding_ == csv_encoding::latin1 && !strict_quote_syntax_)
      transforms_.prepare_latin1_cleanup();
    prepared_quoted_records_ = supports_quoted_records();
    if (prepared_quoted_records_ && transform_matched_rows_)
      transforms_.prepare_ascii_cleanup();
    prepare_raw_pair_filter();
    if (prepared_quoted_records_ && layout_ == batch_layout::latin1_cleanup) {
      quoted_cleanup_columns_.clear();
      quoted_digit_columns_.clear();
      for (const auto column : transforms_.bound_columns(max_fast_record_fields)) {
        auto& columns = transforms_.has_latin1_digit_removal(column) ? quoted_digit_columns_ : quoted_cleanup_columns_;
        columns.push_back(column);
      }
    }
    return true;
  }

  csv_batch* write_prepared_batch(const uint8_t* data, size_t len, bool final, bool compact_offsets) {
    if (parse_failed_)
      return nullptr;
    if (!prepared_configuration_) {
      set_error("parser has no prepared configuration");
      return nullptr;
    }
    const bool can_compact = compact_offsets && !projection_enabled_ &&
                             (layout_ == batch_layout::latin1_cleanup ||
                              (layout_ == batch_layout::latin1_quoted_spans && !transform_matched_rows_));
    auto batch = std::move(recycled_batch_);
    if (!batch || batch->field_offsets.compact() != can_compact) {
      batch = std::make_unique<csv_batch>(can_compact);
    }
    batch->input_bytes = len;
    select_input(data, len, false);
    const size_t reserve_len = max_record_bytes_ == 0 ? len : std::min<uint64_t>(len, max_record_bytes_);
    if (filters_.empty()) {
      batch->reserve(reserve_len, encoding_);
    } else {
      reserve_filtered_batch(*batch, reserve_len);
    }
    mode_ = output_mode::batch;
    batch_ = batch.get();
    direct_projection_ = prepared_direct_projection_;
    const auto first_physical_row = physical_rows_;
    parse_projected_batch(data, len, final, prepared_quoted_records_);
    if (!batch->quoted_rows.empty()) {
      batch->quoted_rows.resize(batch->row_offsets.size() - 1, 0);
    }
    if (!parse_failed_ && !filters_.empty() && len != 0) {
      filtered_batch_input_len_ = len;
      filtered_batch_data_size_ = batch->data.size();
      filtered_batch_field_count_ = batch->field_offsets.size() - 1;
      filtered_batch_row_count_ = batch->row_offsets.size() - 1;
      const auto physical_rows = physical_rows_ - first_physical_row;
      // Decoding buffered masks costs extra on accepted rows. Use them on wide
      // records with few predicates when the previous batch rejected most rows.
      defer_quoted_offsets_ = prepared_quoted_records_ && fixed_columns_ >= 16 &&
                              fixed_columns_ <= max_fast_record_fields && filters_.size() <= 3 && physical_rows != 0 &&
                              filtered_batch_row_count_ <= physical_rows / 2;
    }
    batch_ = nullptr;
    return parse_failed_ ? nullptr : batch.release();
  }

  bool recycle_batch(std::unique_ptr<csv_batch> batch) {
    constexpr size_t max_retained_bytes = 8 * 1024 * 1024;
    constexpr size_t min_retained_bytes = 64 * 1024;
    constexpr size_t buffers_per_input_byte = 4;
    // Budget for the whole input chunk, including metadata and allocation headroom.
    const size_t budget =
        std::max(min_retained_bytes,
                 std::min(batch->input_bytes, max_retained_bytes / buffers_per_input_byte) * buffers_per_input_byte);
    if (batch->capacity_bytes() > budget) {
      return false;
    }
    batch->clear();
    recycled_batch_ = std::move(batch);
    return true;
  }

  uint64_t write_prepared_count(const uint8_t* data, size_t len, bool final) {
    if (parse_failed_)
      return prepared_count_error;
    if (!prepared_configuration_) {
      set_error("parser has no prepared configuration");
      return prepared_count_error;
    }
    mode_ = output_mode::count;
    direct_projection_ = false;
    emitted_rows_ = 0;
    select_input(data, len, false);
    if ((strict_quote_syntax_ || !filters_.empty()) && prepared_quoted_records_ && likely_quoted_records(data, len)) {
      parse<true>(data, len);
    } else {
      parse(data, len);
    }
    if (final && !parse_failed_ && !limit_reached()) {
      finish_stream();
    }
    return error_.empty() ? emitted_rows_ : prepared_count_error;
  }

  csv_batch* write_raw_records(const uint8_t* data, size_t len, bool final) {
    if (parse_failed_)
      return nullptr;
    if (!prepared_configuration_ || quotes_ || !lf_only_ || projection_enabled_ || transform_matched_rows_) {
      set_error("raw records require a prepared literal LF dialect without projection or transforms");
      return nullptr;
    }
    return raw_pair_values_ ? write_raw_batch<true>(data, len, final) : write_raw_batch<false>(data, len, final);
  }

  csv_batch* write_batch(const uint8_t* data, size_t len, bool final) {
    if (encoding_ == csv_encoding::latin1) {
      return write_latin1_batch_impl(data, len, final, false);
    }
    return write_batch_impl(data, len, final, false);
  }

  csv_batch* write_strict_batch(const uint8_t* data, size_t len, bool final) {
    if (encoding_ == csv_encoding::latin1) {
      return write_latin1_batch_impl(data, len, final, true);
    }
    return write_batch_impl(data, len, final, true);
  }

  csv_batch* write_fixed_batch(const uint8_t* data, size_t len, bool final, uint32_t fixed_columns) {
    if (fixed_columns == 0) {
      set_error("fixed columns must be greater than zero");
      return nullptr;
    }

    select_input(data, len, true);
    auto batch = std::make_unique<csv_batch>();
    batch->reserve_fixed(len, encoding_, fixed_columns);
    mode_ = output_mode::batch;
    batch_ = batch.get();
    configure(nullptr, 0, row_filter{});
    fixed_columns_ = fixed_columns;
    strict_quote_syntax_ = false;
    parse_failed_ = false;
    emitted_rows_ = 0;
    parse<true>(data, len);
    if (!parse_failed_ && final && !limit_reached()) {
      finish_stream();
    } else if (!parse_failed_) {
      spill_pending_row();
    }
    fixed_columns_ = 0;
    strict_quote_syntax_ = false;
    batch_ = nullptr;
    if (parse_failed_) {
      return nullptr;
    }
    return batch.release();
  }

  csv_batch* write_projected_batch(const uint8_t* data, size_t len, bool final, const uint32_t* selected_columns,
                                   size_t selected_columns_len, row_filter filter) {
    return write_projected_batch_where_all(data, len, final, selected_columns, selected_columns_len,
                                           filter.enabled ? &filter : nullptr, filter.enabled ? 1 : 0);
  }

  csv_batch* write_projected_batch_where_all(const uint8_t* data, size_t len, bool final,
                                             const uint32_t* selected_columns, size_t selected_columns_len,
                                             const row_filter* filters, size_t filter_count) {
    select_input(data, len, false);
    auto batch = std::make_unique<csv_batch>();
    batch->reserve(len, encoding_);
    mode_ = output_mode::batch;
    batch_ = batch.get();
    allow_direct_projection_ = true;
    if (!configure(selected_columns, selected_columns_len, filters, filter_count)) {
      batch_ = nullptr;
      return nullptr;
    }
    parse_projected_batch(data, len, final);
    batch_ = nullptr;
    return parse_failed_ ? nullptr : batch.release();
  }

  csv_batch* finish_batch() { return write_batch(nullptr, 0, true); }

  csv_batch* finish_strict_batch() { return write_strict_batch(nullptr, 0, true); }

  csv_batch* finish_fixed_batch(uint32_t fixed_columns) { return write_fixed_batch(nullptr, 0, true, fixed_columns); }

  uint64_t write_count(const uint8_t* data, size_t len, bool final) {
    return write_count_where(data, len, final, row_filter{});
  }

  uint64_t write_count_where_equals(const uint8_t* data, size_t len, bool final, row_filter filter) {
    filter.kind = filter.enabled ? row_filter_kind::equals : row_filter_kind::none;
    return write_count_where(data, len, final, filter);
  }

  uint64_t write_count_where(const uint8_t* data, size_t len, bool final, row_filter filter) {
    return write_count_where_all(data, len, final, filter.enabled ? &filter : nullptr, filter.enabled ? 1 : 0);
  }

  uint64_t write_count_where_all(const uint8_t* data, size_t len, bool final, const row_filter* filters,
                                 size_t filter_count) {
    mode_ = output_mode::count;
    if (!configure(nullptr, 0, filters, filter_count)) {
      return 0;
    }
    emitted_rows_ = 0;
    select_input(data, len, false);
    parse(data, len);
    if (final && !limit_reached()) {
      finish_stream();
    }
    return emitted_rows_;
  }

  uint64_t finish_count() { return write_count(nullptr, 0, true); }

  uint64_t finish_count_where_all(const row_filter* filters, size_t filter_count) {
    return write_count_where_all(nullptr, 0, true, filters, filter_count);
  }

  void reset_stream() {
    skipped_header_.reset();
    recycled_batch_.reset();
    physical_rows_ = 0;
    empty_rows_ = 0;
    header_record_ = 0;
    record_bytes_ = 0;
    rows_to_skip_ = initial_skip_;
    rows_left_ = initial_limit_;
    skip_state_ = {};
    reset_row_state();
    pending_row_.clear_active_field();
    raw_record_carry_.clear();
    error_.clear();
    batch_ = nullptr;
    parse_failed_ = false;
    strict_expected_columns_ = 0;
    strict_expected_columns_seen_ = false;
    record_ = {};
    emitted_rows_ = 0;
    filtered_batch_input_len_ = 0;
    filtered_batch_data_size_ = 0;
    filtered_batch_field_count_ = 0;
    filtered_batch_row_count_ = 0;
    defer_quoted_offsets_ = false;
    complete_quoted_field_has_escape_ = false;
  }

  void reset() {
    transforms_ = {};
    transform_matched_rows_ = false;
    reset_stream();
    configuration_initialized_ = false;
    prepared_configuration_ = false;
    prepared_direct_projection_ = false;
    prepared_quoted_records_ = false;
    transformed_quoted_spans_ = false;
    owned_selected_columns_.clear();
    owned_filter_values_.clear();
    owned_filter_offsets_.clear();
    pending_row_.projected_fields.clear();
    selected_columns_ = nullptr;
    selected_columns_len_ = 0;
    projection_enabled_ = false;
    filters_.clear();
    first_filter_by_column_.clear();
    next_filter_.clear();
    in_filter_caches_.clear();
    regex_filter_caches_.clear();
    row_filter_seen_.clear();
    row_filter_matched_.clear();
    filter_truth_stack_.clear();
    conjunctive_filters_ = true;
    direct_projection_ = false;
    allow_direct_projection_ = false;
  }

  const char* last_error() const { return error_.empty() ? "" : error_.c_str(); }

  void set_error(const char* value) { error_ = value; }

private:
  bool capturing_header() const { return capture_physical_header_ && schema_rows() == 0; }

  void skip_empty_record() {
    ++physical_rows_;
    ++empty_rows_;
    if (rows_to_skip_ != 0) {
      --rows_to_skip_;
    }
  }

  static constexpr size_t max_raw_pair_values = 8;

  template <bool pair_filter> csv_batch* write_raw_batch(const uint8_t* data, size_t len, bool final) {
    auto batch = std::make_unique<csv_batch>();
    raw_record_output output{*batch, {}};
    const auto* start = reinterpret_cast<const char*>(data);
    while (len != 0 && !limit_reached()) {
      const auto* lf = static_cast<const char*>(std::memchr(start, '\n', len));
      const size_t payload = lf == nullptr ? len : static_cast<size_t>(lf - start);
      if (max_record_bytes_ != 0 && payload > max_record_bytes_ - raw_record_carry_.size()) {
        const size_t available = max_record_bytes_ - raw_record_carry_.size();
        const size_t column =
            std::count(raw_record_carry_.begin(), raw_record_carry_.end(), static_cast<char>(delimiter_)) +
            std::count(start, start + available, static_cast<char>(delimiter_));
        fail_parse("maxRecordBytes exceeded", column + 1);
        return nullptr;
      }
      if (lf == nullptr) {
        raw_record_carry_.append(start, len);
        break;
      }

      const size_t length = static_cast<size_t>(lf - start) + 1;
      if (raw_record_carry_.empty()) {
        if (!append_raw_record<pair_filter>(output, std::string_view(start, length), length - 1)) {
          return nullptr;
        }
      } else {
        raw_record_carry_.append(start, length);
        if (!append_raw_record<pair_filter>(output, raw_record_carry_, raw_record_carry_.size() - 1)) {
          return nullptr;
        }
        // Copy the carried record before reusing its storage.
        output.flush();
        raw_record_carry_.clear();
      }
      start += length;
      len -= length;
    }
    if (final && !limit_reached() && !raw_record_carry_.empty()) {
      output.flush();
      if (!append_raw_record<pair_filter>(output, raw_record_carry_, raw_record_carry_.size())) {
        return nullptr;
      }
      output.flush();
      raw_record_carry_.clear();
    }
    output.flush();
    return batch.release();
  }

  void prepare_raw_pair_filter() {
    raw_pair_values_.reset();
    if (quotes_ || !lf_only_ || encoding_ != csv_encoding::utf8 || fixed_columns_ != 0 || filters_.size() != 1) {
      return;
    }
    const auto& filter = filters_.front();
    std::array<uint16_t, max_raw_pair_values> values;
    if (filter.kind != row_filter_kind::in || filter.value_count == 0 || filter.value_count > values.size()) {
      return;
    }
    for (size_t i = 0; i < filter.value_count; ++i) {
      const auto start = filter.value_offsets[i];
      const auto* value = filter.values_data + start;
      // Matching a fixed-width prefix proves the field length only when the values contain no separator.
      if (filter.value_offsets[i + 1] - start != sizeof(uint16_t) || std::memchr(value, delimiter_, sizeof(uint16_t))) {
        return;
      }
      std::memcpy(&values[i], value, sizeof(uint16_t));
    }
    std::fill(values.begin() + filter.value_count, values.end(), values[0]);
    raw_pair_values_ = values;
  }

  HWY_ATTR bool matches_raw_pair(const char* field) const {
    uint16_t key;
    std::memcpy(&key, field, sizeof(key));
    const hn::FixedTag<uint16_t, max_raw_pair_values> tag;
    return !hn::AllFalse(tag, hn::Eq(hn::LoadU(tag, raw_pair_values_->data()), hn::Set(tag, key)));
  }

  std::string_view raw_filter_value(const char* start, const char* end) {
    const auto* bytes = reinterpret_cast<const uint8_t*>(start);
    const size_t length = static_cast<size_t>(end - start);
    if (encoding_ != csv_encoding::latin1 || is_ascii(bytes, length)) {
      return {start, length};
    }
    utf8_filter_field_.clear();
    append_latin1(utf8_filter_field_, bytes, length);
    return utf8_filter_field_;
  }

  // One predicate can decide a row without updating or clearing Boolean program state.
  template <bool pair_filter> size_t matching_raw_field_count(const char* field, const char* end) {
    const size_t column = filters_.front().column;
    for (size_t i = 0; i < column; ++i) {
      const auto* separator =
          static_cast<const char*>(std::memchr(field, delimiter_, static_cast<size_t>(end - field)));
      if (separator == nullptr) {
        return 0;
      }
      field = separator + 1;
    }
    const char* separator;
    if constexpr (pair_filter) {
      const size_t remaining = static_cast<size_t>(end - field);
      constexpr size_t width = sizeof(uint16_t);
      if (remaining < width || (remaining > width && field[width] != delimiter_) || !matches_raw_pair(field)) {
        return 0;
      }
      separator = remaining == width ? nullptr : field + width;
    } else {
      separator = static_cast<const char*>(std::memchr(field, delimiter_, static_cast<size_t>(end - field)));
      if (!field_matches_filter(0, raw_filter_value(field, separator == nullptr ? end : separator))) {
        return 0;
      }
    }
    size_t field_count = column + 1;
    while (separator != nullptr) {
      ++field_count;
      field = separator + 1;
      separator = static_cast<const char*>(std::memchr(field, delimiter_, static_cast<size_t>(end - field)));
    }
    return field_count;
  }

  void emit_raw_record(raw_record_output& output, std::string_view record, size_t field_count) {
    output.append(record, field_count);
    record_emitted_row();
  }

  template <bool pair_filter>
  bool append_raw_record(raw_record_output& output, std::string_view record, size_t payload_length) {
    if (skip_empty_lines_ && payload_length == 0) {
      skip_empty_record();
      return true;
    }
    const bool skipping = rows_to_skip_ != 0;
    if (skipping && (pair_filter || fixed_columns_ == 0)) {
      --rows_to_skip_;
      ++physical_rows_;
      return true;
    }

    const char* field = record.data();
    const char* const end = field + payload_length;
    if (pair_filter || (fixed_columns_ == 0 && filters_.size() == 1)) {
      const size_t field_count = matching_raw_field_count<pair_filter>(field, end);
      if (field_count != 0) {
        emit_raw_record(output, record, field_count);
      }
      ++physical_rows_;
      return true;
    }

    while (true) {
      const auto* separator =
          static_cast<const char*>(std::memchr(field, delimiter_, static_cast<size_t>(end - field)));
      if (!skipping && !row_filter_rejected() && is_filter_column(current_column_)) {
        evaluate_current_field_filters(raw_filter_value(field, separator == nullptr ? end : separator));
      }
      ++current_column_;
      if (separator == nullptr || (fixed_columns_ == 0 && row_filter_rejected())) {
        break;
      }
      field = separator + 1;
    }

    if (fixed_columns_ != 0 && current_column_ != fixed_columns_) {
      fail_parse("fixed row column count mismatch", current_column_);
      return false;
    }
    if (skipping) {
      --rows_to_skip_;
    } else if (row_matches_filters()) {
      emit_raw_record(output, record, current_column_);
    }
    reset_row_state();
    ++physical_rows_;
    return true;
  }

  void reserve_filtered_batch(csv_batch& batch, size_t input_len, size_t sample_input_len = 0) const {
    constexpr size_t initial_input_hint = 32 * 1024;
    const size_t initial_len = std::min(input_len, initial_input_hint);
    const size_t data_multiplier = encoding_ == csv_encoding::latin1 ? 2 : 1;
    const size_t data_limit = std::min(input_len, batch.data.max_size() / data_multiplier) * data_multiplier;
    const size_t field_limit = (input_len / 6) + 32;
    const size_t row_limit = (input_len / 160) + 32;
    const size_t observed_input_len = sample_input_len != 0 ? sample_input_len : filtered_batch_input_len_;
    const size_t observed_fields = sample_input_len != 0 ? batch.row_offsets.back() : filtered_batch_field_count_;
    const size_t observed_data =
        sample_input_len != 0 ? batch.field_offsets[observed_fields] : filtered_batch_data_size_;
    const size_t observed_rows = sample_input_len != 0 ? batch.row_offsets.size() - 1 : filtered_batch_row_count_;

    // Use committed output from a first-write sample or the last chunk, with
    // headroom for changing match density. Input-based caps bound guesses after
    // a large carried row; normal growth handles denser chunks and wide rows.
    const auto capacity_hint = [&](size_t observed_size, size_t initial_size, size_t minimum, size_t maximum) {
      if (observed_input_len == 0) {
        return std::min(initial_size, maximum);
      }
      // A short prefix may miss a large row that is still being parsed.
      const double headroom = sample_input_len != 0 ? 2.0 : 1.25;
      const double estimate = static_cast<double>(observed_size) / static_cast<double>(observed_input_len) *
                              static_cast<double>(input_len) * headroom;
      if (estimate >= static_cast<double>(maximum)) {
        return maximum;
      }
      return std::max(std::min(minimum, maximum), static_cast<size_t>(estimate));
    };
    batch.data.reserve(capacity_hint(observed_data, initial_len * data_multiplier, 4096, data_limit));
    batch.field_offsets.reserve(capacity_hint(observed_fields, (initial_len / 6) + 32, 256, field_limit));
    batch.row_offsets.reserve(capacity_hint(observed_rows, (initial_len / 160) + 32, 32, row_limit));
  }

  // Unvalidated prefixes need only structural scanning. Strict and fixed-width
  // writes parse from the first record so skipped rows participate in validation.
  void select_input(const uint8_t*& data, size_t& len, bool validate_rows) {
    if (limit_reached()) {
      len = 0;
      return;
    }
    if (rows_to_skip_ == 0 || validate_rows || strict_quote_syntax_ || skip_empty_lines_ || max_record_bytes_ != 0 ||
        fixed_columns_ != 0 || data == nullptr || len == 0 || !quotes_ || lf_only_) {
      return;
    }
    size_t consumed = len;
    scan_csv_row_ends<false>(data, len, delimiter_, 0, skip_state_, [&](uint64_t end) {
      ++physical_rows_;
      if (--rows_to_skip_ != 0) {
        return true;
      }
      consumed = static_cast<size_t>(end);
      record_ = skip_state_;
      return false;
    });
    data += consumed;
    len -= consumed;
  }

  void record_emitted_row() {
    ++emitted_rows_;
    if (rows_left_ != std::numeric_limits<uint64_t>::max()) {
      --rows_left_;
    }
  }

  void parse_projected_batch(const uint8_t* data, size_t len, bool final, bool try_quoted_records = false) {
    parse_failed_ = false;
    emitted_rows_ = 0;
    const auto parse_span = [&](size_t size) {
      if (!try_quoted_records) {
        parse(data, size);
      } else if (projection_enabled_) {
        parse<true, quoted_record_output::projection>(data, size);
      } else {
        parse<true>(data, size);
      }
    };
    if (prepared_configuration_ && !filters_.empty() && filtered_batch_input_len_ == 0 && len > 256 * 1024) {
      const size_t sample_len = std::clamp<size_t>(len / 64, 64 * 1024, 256 * 1024);
      parse_span(sample_len);
      if (parse_failed_) {
        return;
      }
      // Continue the same row and batch without finalizing the sampled prefix.
      // A limit reached within the sample must also stop the remaining input.
      if (!limit_reached()) {
        reserve_filtered_batch(*batch_, len, sample_len);
        data += sample_len;
        len -= sample_len;
      }
    }
    if (!limit_reached()) {
      parse_span(len);
    }
    if (parse_failed_) {
      return;
    }
    batch_->quoted_run.flush(batch_->data);
    if (final && !limit_reached()) {
      finish_stream();
    } else {
      spill_pending_row();
    }
  }

  csv_batch* write_latin1_batch_impl(const uint8_t* data, size_t len, bool final, bool strict) {
    select_input(data, len, strict);
    auto batch = std::make_unique<csv_batch>();
    batch->reserve(len, csv_encoding::latin1);
    mode_ = output_mode::batch;
    batch_ = batch.get();
    allow_direct_projection_ = final && !record_.has_record_data();
    configure(nullptr, 0, row_filter{});
    strict_quote_syntax_ = strict;
    parse_failed_ = false;
    emitted_rows_ = 0;
    parse_latin1_batch(data, len, strict);
    if (!parse_failed_ && final && !limit_reached()) {
      finish_stream<true>();
    } else if (!parse_failed_) {
      spill_pending_row();
    }
    strict_quote_syntax_ = false;
    batch_ = nullptr;
    if (parse_failed_) {
      return nullptr;
    }
    return batch.release();
  }

  csv_batch* write_batch_impl(const uint8_t* data, size_t len, bool final, bool strict) {
    select_input(data, len, strict);
    auto batch = std::make_unique<csv_batch>();
    batch->reserve(len, encoding_);
    mode_ = output_mode::batch;
    batch_ = batch.get();
    allow_direct_projection_ = final && !record_.has_record_data();
    configure(nullptr, 0, row_filter{});
    strict_quote_syntax_ = strict;
    parse_failed_ = false;
    emitted_rows_ = 0;
    parse<true>(data, len);
    if (!parse_failed_ && final && !limit_reached()) {
      finish_stream();
    } else if (!parse_failed_) {
      spill_pending_row();
    }
    strict_quote_syntax_ = false;
    batch_ = nullptr;
    if (parse_failed_) {
      return nullptr;
    }
    return batch.release();
  }

  struct in_filter_cache {
    in_filter_cache() = default;
    in_filter_cache(const in_filter_cache&) = delete;
    in_filter_cache& operator=(const in_filter_cache&) = delete;
    in_filter_cache(in_filter_cache&&) noexcept = default;
    in_filter_cache& operator=(in_filter_cache&&) noexcept = default;

    std::vector<std::string> values;
    // Views refer to values after the vector has been fully populated.
    ankerl::unordered_dense::set<std::string_view> value_set;
    bool use_set = false;
  };

  struct regex_filter_cache {
    std::string source;
    std::unique_ptr<re2::RE2> expression;
  };

  bool configure(const uint32_t* selected_columns, size_t selected_columns_len, row_filter filter) {
    return configure(selected_columns, selected_columns_len, filter.enabled ? &filter : nullptr,
                     filter.enabled ? 1 : 0);
  }

  bool configure(const uint32_t* selected_columns, size_t selected_columns_len, const row_filter* filters,
                 size_t filter_count) {
    configuration_initialized_ = true;
    prepared_configuration_ = false;
    selected_columns_ = selected_columns;
    selected_columns_len_ = selected_columns_len;
    projection_enabled_ = selected_columns != nullptr;
    filters_.clear();
    if (filter_count != 0) {
      filters_.assign(filters, filters + filter_count);
    }
    // Nested ALL groups are still a conjunction. Check each leaf once instead of
    // re-evaluating the whole program after every column in wide filtered rows.
    conjunctive_filters_ = std::none_of(filters_.begin(), filters_.end(), [](const row_filter& filter) {
      return filter.kind == row_filter_kind::any_of || filter.kind == row_filter_kind::negate;
    });
    prepare_in_filters();
    if (!prepare_regex_filters()) {
      return false;
    }
    prepare_filter_lookup();
    if (filter_truth_stack_.size() < filter_count) {
      filter_truth_stack_.resize(filter_count);
    }
    if (row_filter_seen_.size() != filter_count) {
      row_filter_seen_.assign(filter_count, false);
      row_filter_matched_.assign(filter_count, false);
      filter_program_truth_ = filter_truth::unknown;
    }
    flat_filter_rejected_ = false;
    if (!conjunctive_filters_) {
      filter_program_truth_ = evaluate_filter_program();
    } else {
      for (size_t index = 0; index < filter_count; ++index) {
        if (row_filter_seen_[index] && !row_filter_matched_[index]) {
          flat_filter_rejected_ = true;
          break;
        }
      }
    }
    selected_output_by_column_.clear();

    if (projection_enabled_) {
      uint32_t max_column = 0;
      for (size_t i = 0; i < selected_columns_len_; ++i) {
        if (selected_columns_[i] > max_column) {
          max_column = selected_columns_[i];
        }
      }
      selected_output_by_column_.assign(static_cast<size_t>(max_column) + 1, no_selected_output);
      // Projection validation gives each physical column exactly one output slot.
      for (size_t i = 0; i < selected_columns_len_; ++i) {
        const uint32_t column = selected_columns_[i];
        selected_output_by_column_[column] = static_cast<uint16_t>(i);
      }
    }
    direct_projection_ = can_use_direct_projection();
    if (projection_enabled_ && !direct_projection_ && mode_ == output_mode::batch) {
      if (pending_row_.projected_fields.size() != selected_columns_len_) {
        pending_row_.projected_fields.assign(selected_columns_len_, std::string{});
      }
    } else if (!record_.has_record_data()) {
      // A per-write mode change may still have deferred fields in the current row.
      pending_row_.projected_fields.clear();
    }
    if (!direct_projection_ && mode_ == output_mode::batch) {
      defer_direct_projection_carry();
    }
    return true;
  }

  void prepare_filter_lookup() {
    first_filter_by_column_.clear();
    next_filter_.clear();
    if (filters_.empty()) {
      return;
    }

    uint32_t max_column = 0;
    for (const auto& filter : filters_) {
      if (is_boolean_operator(filter.kind)) {
        continue;
      }
      max_column = std::max(max_column, filter.column);
    }
    first_filter_by_column_.assign(static_cast<size_t>(max_column) + 1, std::numeric_limits<uint32_t>::max());
    next_filter_.resize(filters_.size());
    for (size_t index = 0; index < filters_.size(); ++index) {
      if (is_boolean_operator(filters_[index].kind)) {
        next_filter_[index] = std::numeric_limits<uint32_t>::max();
        continue;
      }
      const uint32_t filter_index = checked_u32(index);
      const uint32_t column = filters_[index].column;
      next_filter_[index] = first_filter_by_column_[column];
      first_filter_by_column_[column] = filter_index;
    }
  }

  void prepare_in_filters() {
    in_filter_caches_.resize(filters_.size());
    for (size_t index = 0; index < filters_.size(); ++index) {
      prepare_in_filter(filters_[index], in_filter_caches_[index]);
    }
  }

  bool prepare_regex_filters() {
    regex_filter_caches_.resize(filters_.size());
    for (size_t index = 0; index < filters_.size(); ++index) {
      const auto& filter = filters_[index];
      auto& cache = regex_filter_caches_[index];
      if (!filter.enabled || filter.kind != row_filter_kind::regex) {
        cache.source.clear();
        cache.expression.reset();
        continue;
      }

      std::string source;
      if (filter.value_len != 0) {
        source.assign(reinterpret_cast<const char*>(filter.value), filter.value_len);
      }
      if (cache.expression != nullptr && cache.source == source) {
        continue;
      }

      std::string message;
      auto expression = compile_regex(source, false, message);
      if (!expression) {
        set_error(message.c_str());
        return false;
      }
      cache.source = std::move(source);
      cache.expression = std::move(expression);
    }
    return true;
  }

  void prepare_in_filter(const row_filter& filter, in_filter_cache& cache) {
    constexpr size_t hash_filter_threshold = 8;
    if (!filter.enabled || (filter.kind != row_filter_kind::in && filter.kind != row_filter_kind::noin) ||
        filter.value_count < hash_filter_threshold) {
      cache.use_set = false;
      return;
    }

    bool unchanged = cache.values.size() == filter.value_count;
    for (size_t index = 0; unchanged && index < filter.value_count; ++index) {
      const uint32_t start = filter.value_offsets[index];
      const uint32_t end = filter.value_offsets[index + 1];
      const size_t len = end - start;
      const auto& cached = cache.values[index];
      unchanged =
          cached.size() == len && (len == 0 || std::memcmp(cached.data(), filter.values_data + start, len) == 0);
    }
    if (unchanged) {
      cache.use_set = true;
      return;
    }

    cache.value_set.clear();
    cache.values.clear();
    cache.values.reserve(filter.value_count);
    for (size_t index = 0; index < filter.value_count; ++index) {
      const uint32_t start = filter.value_offsets[index];
      const uint32_t end = filter.value_offsets[index + 1];
      if (end == start) {
        cache.values.emplace_back();
      } else {
        cache.values.emplace_back(reinterpret_cast<const char*>(filter.values_data + start), end - start);
      }
    }

    cache.value_set.reserve(filter.value_count);
    for (const auto& value : cache.values) {
      cache.value_set.insert(value);
    }
    cache.use_set = true;
  }

  void parse_latin1_batch(const uint8_t* data, size_t len, bool strict) {
    if (data == nullptr || len == 0) {
      return;
    }

    size_t i = 0;
    unsigned misses_left = record_fast_path_miss_limit;
    while (i < len) {
      if (record_.in_quotes()) {
        if (record_.quote_pending()) {
          switch (resolve_record_quote(data[i])) {
          case csv_quote_transition::escaped:
            pending_row_.field.push_back('"');
            ++i;
            continue;
          case csv_quote_transition::invalid:
            return;
          case csv_quote_transition::closed:
            break;
          }
        } else {
          const size_t quote = find_byte_simd(data + i, len - i, '"');
          const size_t span = quote == npos ? len - i : quote;
          append_latin1_batch_span(data + i, span);
          i += span;

          if (i < len && data[i] == '"') {
            record_.defer_quote();
            ++i;
          }
          continue;
        }
      }

      const uint8_t byte = data[i];
      if (record_.after_cr() && record_.resolve_cr(byte)) {
        ++i;
        continue;
      }

      if (byte == delimiter_) {
        finish_latin1_batch_field();
        record_.start_next_field();
        ++i;
        continue;
      }

      if (is_record_terminator(byte)) {
        if (!finish_latin1_batch_row(strict, byte)) {
          return;
        }
        ++i;
        continue;
      }

      if (byte == '"' && record_.at_field_start()) {
        if (!record_.has_record_data() && current_column_ == 0 && misses_left != 0) {
          const size_t consumed = try_quoted_record(data + i, len - i);
          if (consumed != 0) {
            if (parse_failed_ || limit_reached()) {
              return;
            }
            i += consumed;
            misses_left = record_fast_path_miss_limit;
            continue;
          }
          --misses_left;
        }
        const size_t close_quote = find_complete_quoted_field_close(data + i, len - i);
        if (close_quote != npos) {
          append_latin1_batch_quoted_field(data + i, close_quote);
          const size_t terminator_index = i + close_quote + 1;
          const uint8_t terminator = data[terminator_index];
          if (terminator == delimiter_) {
            finish_latin1_batch_field();
            record_.start_next_field();
            i = terminator_index + 1;
            continue;
          }
          if (is_record_terminator(terminator)) {
            if (!finish_latin1_batch_row(strict, terminator)) {
              return;
            }
            i = terminator_index + 1;
            continue;
          }
          i = terminator_index;
          continue;
        }

        record_.open_quote();
        ++i;
        continue;
      }

      if (strict && byte == '"') {
        fail_parse("strict CSV quote syntax error: unescaped quote in unquoted field");
        return;
      }

      const size_t found = strict ? find_strict_plain_special_simd(data + i, len - i, delimiter_)
                                  : find_plain_special_simd(data + i, len - i, delimiter_);
      const size_t span = found == npos ? len - i : found;
      record_.consume_unquoted_span();
      append_latin1_batch_span(data + i, span);
      i += span;
    }
  }

  // Sample one line ending per count chunk. Unquoted endings favor the general field loop.
  static bool likely_quoted_records(const uint8_t* data, size_t len) {
    if (len == 0)
      return false;
    const size_t sample = std::min(len, max_fast_record_bytes);
    const auto* lf = static_cast<const uint8_t*>(std::memchr(data, '\n', sample));
    return lf != nullptr && lf != data && (lf[-1] == '"' || (lf[-1] == '\r' && lf - data >= 2 && lf[-2] == '"'));
  }

  static void append_field_ends(record_field_ends& ends, size_t& field_count, size_t offset, uint64_t boundaries) {
    while (boundaries != 0) {
      ends[field_count++] = static_cast<uint16_t>(offset + std::countr_zero(boundaries));
      boundaries &= boundaries - 1;
    }
  }

  struct quoted_field_masks {
    struct block {
      uint64_t closes;
      uint16_t offset;
      uint8_t fields_through;
    };

    // Each stored mask contains at least one field end.
    std::array<block, max_fast_record_fields> blocks;
    size_t size = 0;

    size_t end_at(size_t column, const record_field_ends& scalar_ends) const {
      if (size == 0 || column >= blocks[size - 1].fields_through)
        return scalar_ends[column];
      size_t index = 0;
      size_t first_column = 0;
      while (column >= blocks[index].fields_through) {
        first_column = blocks[index++].fields_through;
      }
      uint64_t closes = blocks[index].closes;
      for (size_t skip = first_column; skip < column; ++skip) {
        closes &= closes - 1;
      }
      return blocks[index].offset + std::countr_zero(closes);
    }

    void expand(record_field_ends& ends) const {
      size_t column = 0;
      for (size_t index = 0; index < size; ++index) {
        append_field_ends(ends, column, blocks[index].offset, blocks[index].closes);
      }
    }
  };

  template <bool defer_offsets = false>
  HWY_ATTR size_t scan_quoted_fields(const uint8_t* data, size_t len, record_field_ends& ends, size_t& field_count,
                                     quoted_field_masks* masks = nullptr) const {
#if defined(__aarch64__)
    constexpr size_t lanes = 64;
    auto matches = [](uint8x16x4_t bytes, uint8_t value) {
      const auto needle = vdupq_n_u8(value);
      const auto bit0 = vandq_u8(vceqq_u8(bytes.val[0], needle), vdupq_n_u8(1));
      const auto bit1 = vandq_u8(vceqq_u8(bytes.val[1], needle), vdupq_n_u8(2));
      const auto bit2 = vandq_u8(vceqq_u8(bytes.val[2], needle), vdupq_n_u8(4));
      const auto bit3 = vandq_u8(vceqq_u8(bytes.val[3], needle), vdupq_n_u8(8));
      const auto nibbles = vreinterpretq_u16_u8(vorrq_u8(vorrq_u8(bit0, bit1), vorrq_u8(bit2, bit3)));
      // Pack adjacent nibbles into bytes in input order on little-endian ARM64.
      const auto packed = vmovn_u16(vorrq_u16(nibbles, vshrq_n_u16(nibbles, 4)));
      return vget_lane_u64(vreinterpret_u64_u8(packed), 0);
    };
#else
    const hn::CappedTag<uint8_t, 64> du8;
    const size_t lanes = hn::Lanes(du8);
    auto matches = [du8](auto bytes, uint8_t value)
                       HWY_ATTR { return hn::BitsFromMask(du8, hn::Eq(bytes, hn::Set(du8, value))); };
#endif
    const uint64_t lane_mask = UINT64_MAX >> (64 - lanes);
    const auto record_end = [&](size_t close) -> size_t {
      const size_t after = close + 2;
      if (data[close + 1] == '\n')
        return after;
      return data[close + 1] == '\r' && after < len && data[after] == '\n' ? after + 1 : 0;
    };
    uint64_t next_open = 1; // The record starts with an opening quote.
    for (size_t block = 0; len - block > lanes; block += lanes) {
#if defined(__aarch64__)
      const auto bytes = vld4q_u8(data + block);
#else
      const auto bytes = hn::LoadU(du8, data + block);
#endif
      const uint64_t quotes = matches(bytes, '"');
      if ((quotes | next_open) == 0)
        continue;
      const uint64_t delimiters = matches(bytes, delimiter_);
      const uint64_t following_delimiter =
          (delimiters >> 1) | (uint64_t{data[block + lanes] == delimiter_} << (lanes - 1));
      uint64_t closes = quotes & following_delimiter;
      // An interior closing quote must be followed by the delimiter and the next opening quote.
      // XOR also catches a payload that starts with a delimiter, where the opening quote looks like a close.
      const uint64_t opens = (closes << 2) | next_open;
      const uint64_t unmatched = (quotes ^ opens ^ closes) & lane_mask;
      next_open = closes >> (lanes - 2);
      // Only boundaries before the first exception belong to the verified prefix.
      if (unmatched != 0)
        closes &= (unmatched & -unmatched) - 1;
      const size_t end_count = std::popcount(closes);
      if (field_count + end_count > ends.size())
        return 0;
      if constexpr (defer_offsets) {
        if (closes != 0) {
          field_count += end_count;
          masks->blocks[masks->size++] = {closes, static_cast<uint16_t>(block), static_cast<uint8_t>(field_count)};
        }
      } else {
        append_field_ends(ends, field_count, block, closes);
      }
      if (unmatched != 0) {
        const size_t end = block + std::countr_zero(unmatched);
        if (data[end] == '"' && field_count < ends.size()) {
          if (const size_t consumed = record_end(end)) {
            ends[field_count++] = static_cast<uint16_t>(end);
            return consumed;
          }
        }
        break;
      }
    }
    // Finish a short tail or disambiguate a delimiter at the start of a quoted payload.
    size_t cursor = 0;
    if (field_count != 0) {
      const size_t last = defer_offsets ? masks->end_at(field_count - 1, ends) : ends[field_count - 1];
      cursor = last + 2;
    }
    while (cursor < len && data[cursor] == '"' && field_count < ends.size()) {
      const auto* close = static_cast<const uint8_t*>(std::memchr(data + cursor + 1, '"', len - cursor - 1));
      if (close == nullptr || static_cast<size_t>(close - data) + 1 >= len)
        return 0;
      const size_t end = close - data;
      ends[field_count++] = static_cast<uint16_t>(end);
      cursor = end + 2;
      if (data[end + 1] != delimiter_)
        return record_end(end);
    }
    return 0;
  }

  // Success consumes a complete LF or CRLF terminator. A miss lets the general
  // parser resume from the same record start.
  template <quoted_record_output output_fields = quoted_record_output::all_fields, bool defer_quoted_copy = false>
  HWY_ATTR size_t try_quoted_record(const uint8_t* data, size_t available) {
    if (capturing_header())
      return 0;
    record_field_ends ends;
    quoted_field_masks masks;
    size_t field_count = 0;
    const size_t len = std::min(available, max_fast_record_bytes);
    const bool defer_offsets = defer_quoted_offsets_;
    const size_t consumed = defer_offsets ? scan_quoted_fields<true>(data, len, ends, field_count, &masks)
                                          : scan_quoted_fields(data, len, ends, field_count);
    if (consumed == 0)
      return 0;
    // Let finish_row report the physical width mismatch, even if a filter would reject this record.
    if (fixed_columns_ != 0 && field_count != fixed_columns_) {
      return 0;
    }
    if (strict_quote_syntax_ && !valid_strict_width(field_count)) {
      return consumed;
    }
    if (rows_to_skip_ != 0) {
      // Strict reads validate skipped widths and may capture the original header.
      if (strict_quote_syntax_) {
        return 0;
      }
      --rows_to_skip_;
      ++physical_rows_;
      return consumed;
    }

    const auto field_at = [&](size_t column, const quoted_field_masks* index = nullptr) {
      // A closing quote, delimiter and opening quote separate consecutive payloads.
      const auto end_at = [&](size_t i) { return index == nullptr ? ends[i] : index->end_at(i, ends); };
      const size_t start = column == 0 ? 1 : end_at(column - 1) + 3;
      return std::string_view(reinterpret_cast<const char*>(data + start), end_at(column) - start);
    };
    for (size_t index = 0; index < filters_.size(); ++index) {
      const auto& filter = filters_[index];
      if (filter.kind == row_filter_kind::all_of) {
        continue;
      }
      // Every leaf predicate requires the physical column to be present.
      if (filter.column >= field_count ||
          !field_matches_filter(index, field_at(filter.column, defer_offsets ? &masks : nullptr))) {
        ++physical_rows_;
        return consumed;
      }
    }

    if (mode_ == output_mode::count) {
      record_emitted_row();
      ++physical_rows_;
      return consumed;
    }
    if (defer_offsets)
      masks.expand(ends);

    const size_t cursor = ends[field_count - 1] + 2;
    if constexpr (output_fields == quoted_record_output::projection) {
      const bool transcode = layout_ == batch_layout::utf8 && encoding_ == csv_encoding::latin1;
      for (size_t index = 0; index < selected_columns_len_; ++index) {
        const auto column = selected_columns_[index];
        if (column < field_count) {
          const auto field = field_at(column);
          if (!field.empty()) {
            if (transcode) {
              append_latin1(batch_->data, reinterpret_cast<const uint8_t*>(field.data()), field.size());
            } else {
              batch_->data.append(field);
            }
          }
        }
        batch_->field_offsets.push_back(batch_->data.size());
      }
    } else if (transform_matched_rows_) {
      if (!append_transformed_quoted_record(data, cursor, field_count, ends, field_at)) {
        fail_parse("invalid field transform");
        return consumed;
      }
    } else if (layout_ == batch_layout::latin1_quoted_spans && prepared_configuration_) {
      const std::string_view record(reinterpret_cast<const char*>(data), cursor);
      const bool append_to_run = defer_quoted_copy && cursor == consumed;
      size_t row_start;
      if (append_to_run) {
        row_start = batch_->quoted_run.append(batch_->data, record);
      } else {
        batch_->quoted_run.flush(batch_->data);
        row_start = batch_->data.size();
        batch_->data.append(record);
      }
      finish_quoted_spans(row_start, ends, field_count, !append_to_run);
    } else if (encoding_ == csv_encoding::latin1 && !is_ascii(data, cursor)) {
      for (size_t column = 0; column < field_count; ++column) {
        const auto field = field_at(column);
        append_latin1(batch_->data, reinterpret_cast<const uint8_t*>(field.data()), field.size());
        batch_->field_offsets.push_back(batch_->data.size());
      }
    } else {
      append_packed_record<true>(data, ends, field_count);
    }
    finish_batch_row();
    if (!parse_failed_) {
      record_emitted_row();
      ++physical_rows_;
    }
    return consumed;
  }

  // Collect delimiters once per SIMD block, then pack the payload of a complete record.
  HWY_ATTR size_t try_unquoted_record(const uint8_t* data, size_t available) {
    const size_t len = std::min(available, max_fast_record_bytes);
    record_field_ends ends;
    size_t field_count = 0;
    size_t cursor = 0;
    size_t row_end = npos;
    const hn::CappedTag<uint8_t, 64> du8;
    const size_t lanes = hn::Lanes(du8);
    const auto delimiter = hn::Set(du8, delimiter_);
    const auto quote = hn::Set(du8, static_cast<uint8_t>('"'));
    const auto lf = hn::Set(du8, static_cast<uint8_t>('\n'));
    const auto cr = hn::Set(du8, static_cast<uint8_t>('\r'));
    for (; cursor + lanes <= len; cursor += lanes) {
      const auto bytes = hn::LoadU(du8, data + cursor);
      const auto end_or_quote = hn::Or(hn::Or(hn::Eq(bytes, lf), hn::Eq(bytes, cr)), hn::Eq(bytes, quote));
      const uint64_t events = hn::BitsFromMask(du8, end_or_quote);
      uint64_t delimiters = hn::BitsFromMask(du8, hn::Eq(bytes, delimiter));
      if (events != 0) {
        const size_t lane = std::countr_zero(events);
        row_end = cursor + lane;
        if (data[row_end] == '"')
          return 0;
        delimiters &= (uint64_t{1} << lane) - 1;
      }
      // Leave room for the last field's end at the record terminator.
      if (field_count + static_cast<size_t>(std::popcount(delimiters)) >= ends.size())
        return 0;
      append_field_ends(ends, field_count, cursor, delimiters);
      if (events != 0)
        break;
    }
    if (row_end == npos) {
      for (; cursor < len; ++cursor) {
        const uint8_t byte = data[cursor];
        if (byte == '"')
          return 0;
        if (is_record_terminator(byte)) {
          row_end = cursor;
          break;
        }
        if (byte == delimiter_) {
          if (field_count + 1 == ends.size())
            return 0;
          ends[field_count++] = static_cast<uint16_t>(cursor);
        }
      }
    }
    // The general parser handles unfinished records and reports width mismatches.
    if (row_end == npos || (fixed_columns_ != 0 && field_count + 1 != fixed_columns_))
      return 0;
    ends[field_count++] = static_cast<uint16_t>(row_end);
    if (strict_quote_syntax_ && !valid_strict_width(field_count))
      return row_end + 1;
    append_packed_record<false>(data, ends, field_count);
    finish_batch_row();
    record_emitted_row();
    ++physical_rows_;
    record_.finish_record(limit_reached() ? '\n' : data[row_end]);
    return row_end + 1;
  }

  template <bool quoted>
  void append_packed_record(const uint8_t* data, const record_field_ends& ends, size_t field_count) {
    // Consecutive payloads are separated by a delimiter and, for quoted fields, two quotes.
    constexpr size_t separator_bytes = quoted ? 3 : 1;
    constexpr size_t first_payload = quoted ? 1 : 0;
    const size_t payload_size = ends[field_count - 1] - separator_bytes * (field_count - 1) - first_payload;
    const size_t row_start = batch_->data.size();
    const size_t row_end = row_start + payload_size;
    batch_->field_offsets.append(field_count, row_end, [&](auto* offsets) {
      using offset_type = std::remove_pointer_t<decltype(offsets)>;
      batch_->data.resize_and_overwrite(row_end, [&](char* data_out, size_t) noexcept {
        const auto* source = reinterpret_cast<const char*>(data);
        size_t start = first_payload;
        size_t output = row_start;
        for (size_t column = 0; column < field_count; ++column) {
          const size_t end = ends[column];
          const size_t size = end - start;
          if (size != 0)
            copy_field_bytes(data_out + output, source + start, size);
          output += size;
          offsets[column] = static_cast<offset_type>(output);
          start = end + separator_bytes;
        }
        return output;
      });
    });
  }

  void finish_quoted_spans(size_t output, const record_field_ends& ends, size_t field_count,
                           bool normalize_terminator = true) {
    // Each span includes its opening quote, closing quote and one terminator.
    batch_->field_offsets.append(field_count, output + ends[field_count - 1] + 2, [&](auto* offsets) {
      const auto base = static_cast<std::remove_pointer_t<decltype(offsets)>>(output + 2);
      for (size_t column = 0; column < field_count; ++column) {
        offsets[column] = base + ends[column];
      }
    });
    mark_quoted_spans(normalize_terminator);
  }

  void mark_quoted_spans(bool normalize_terminator = true) {
    if (normalize_terminator)
      batch_->data.back() = '\n'; // Store LF for both record endings.
    batch_->quoted_rows.resize(batch_->row_offsets.size(), 0);
    batch_->quoted_rows.back() = row_storage::quoted_span;
  }

  void append_latin1_spans_with_digit_removal(const uint8_t* data, size_t field_count, const record_field_ends& ends,
                                              const auto& field_at) {
    const auto* input = reinterpret_cast<const char*>(data);
    size_t next_column = 0;
    size_t copied = 0;
    // Copy each run of untouched spans once and translate their cumulative offsets.
    const auto append_through = [&](size_t end_column) {
      if (end_column == next_column)
        return;
      const size_t output = batch_->data.size();
      const size_t through = ends[end_column - 1] + 2;
      batch_->data.append(input + copied, through - copied);
      while (next_column < end_column)
        batch_->field_offsets.push_back(output + ends[next_column++] + 2 - copied);
      copied = through;
    };

    for (const auto column : quoted_digit_columns_) {
      if (column >= field_count)
        break;
      const auto field = field_at(column);
      if (transforms_.can_keep_latin1_digit_span(column, field))
        continue;
      append_through(column);
      batch_->data.push_back('"');
      transforms_.append_latin1_digits(batch_->data, column, field);
      batch_->data.append(input + ends[column], 2);
      batch_->field_offsets.push_back(batch_->data.size());
      copied = ends[column] + 2;
      next_column = column + 1;
    }
    append_through(field_count);
    mark_quoted_spans();
  }

  void append_uniform_ascii_cleanup(size_t len, size_t field_count, const auto& field_at, bool trim,
                                    std::optional<transform_kind> casing) {
    // Reserve for the untrimmed payload. The fields' two quotes and terminators are omitted.
    const size_t start = batch_->data.size();
    auto& field_offsets = batch_->field_offsets.widen();
    const size_t first = field_offsets.size();
    field_offsets.resize(first + field_count);
    uint64_t* const offsets = field_offsets.data() + first;
    batch_->data.resize_and_overwrite(start + (len - 3 * field_count), [&](char* data_out, size_t) noexcept {
      size_t output = start;
      for (size_t column = 0; column < field_count; ++column) {
        auto field = field_at(column);
        if (trim) {
          while (!field.empty() && ascii_whitespace(field.front()))
            field.remove_prefix(1);
          while (!field.empty() && ascii_whitespace(field.back()))
            field.remove_suffix(1);
        }
        if (!field.empty())
          copy_field_bytes(data_out + output, field.data(), field.size());
        output += field.size();
        offsets[column] = output;
      }
      if (casing.has_value()) {
        const char first_letter = *casing == transform_kind::upper ? 'a' : 'A';
        const char last_letter = first_letter + ('z' - 'a');
        for (size_t i = start; i < output; ++i) {
          const char byte = data_out[i];
          data_out[i] = byte >= first_letter && byte <= last_letter ? byte ^ ('a' ^ 'A') : byte;
        }
      }
      return output;
    });
  }

  bool try_append_latin1_cleanup_spans(const uint8_t* data, size_t len, size_t field_count,
                                       const record_field_ends& ends, const auto& field_at) {
    static_assert(max_fast_record_fields <= 64);
    uint64_t change_case = 0;
    for (const uint32_t column : quoted_cleanup_columns_) {
      if (column >= field_count)
        break;
      switch (transforms_.classify_latin1_span(column, field_at(column))) {
      case field_transforms::latin1_span::repack:
        return false;
      case field_transforms::latin1_span::change_case:
        change_case |= uint64_t{1} << column;
        break;
      case field_transforms::latin1_span::unchanged:
        break;
      }
    }
    const size_t first = batch_->field_offsets.size() - 1;
    if (std::any_of(quoted_digit_columns_.begin(), quoted_digit_columns_.end(), [&](uint32_t column) {
          return column < field_count && !transforms_.can_keep_latin1_digit_span(column, field_at(column));
        })) {
      append_latin1_spans_with_digit_removal(data, field_count, ends, field_at);
    } else {
      const size_t output = batch_->data.size();
      batch_->data.append(reinterpret_cast<const char*>(data), len);
      finish_quoted_spans(output, ends, field_count);
    }
    while (change_case != 0) {
      const size_t column = std::countr_zero(change_case);
      const size_t start = batch_->field_offsets[first + column] + 1;
      transforms_.write_ascii(batch_->data.data() + start, column, field_at(column));
      change_case &= change_case - 1;
    }
    return true;
  }

  bool append_transformed_quoted_record(const uint8_t* data, size_t len, size_t field_count,
                                        const record_field_ends& ends, const auto& field_at) {
    if (layout_ == batch_layout::latin1_cleanup &&
        try_append_latin1_cleanup_spans(data, len, field_count, ends, field_at))
      return true;
    const auto* uniform = transforms_.uniform_ascii_cleanup(field_count);
    const bool plain_ascii = is_ascii_without_diacritics({reinterpret_cast<const char*>(data), len});
    if (plain_ascii && transformed_quoted_spans_ && uniform != nullptr &&
        (!uniform->trim || !quoted_record_may_need_trim(data, len))) {
      const size_t output = batch_->data.size();
      // The materializer skips syntax bytes, so alphabetic delimiters may be cased too.
      if (uniform->casing.has_value()) {
        const uint8_t first = *uniform->casing == transform_kind::upper ? 'a' : 'A';
        const uint8_t last = first + ('z' - 'a');
        batch_->data.resize_and_overwrite(output + len, [&](char* data_out, size_t) noexcept {
          char* const copied = data_out + output;
          for (size_t i = 0; i < len; ++i) {
            copied[i] = data[i] >= first && data[i] <= last ? data[i] ^ ('a' ^ 'A') : data[i];
          }
          return output + len;
        });
      } else {
        batch_->data.append(reinterpret_cast<const char*>(data), len);
      }
      finish_quoted_spans(output, ends, field_count);
      return true;
    }
    // Batching short fields amortizes casing. Larger fields already vectorize while copying.
    constexpr size_t max_average_field_bytes = 16;
    if (plain_ascii && uniform != nullptr && layout_ == batch_layout::utf8 && !transformed_quoted_spans_ &&
        len - 3 * field_count <= max_average_field_bytes * field_count) {
      append_uniform_ascii_cleanup(len, field_count, field_at, uniform->trim, uniform->casing);
      return true;
    }
    if (plain_ascii && transforms_.only_ascii_cleanup()) {
      // Each field has two quotes and a terminator. Trim and ASCII casing fit in the original payload.
      const size_t start = batch_->data.size();
      const size_t end_bound = start + (len - 3 * field_count);
      batch_->field_offsets.append(field_count, end_bound, [&](auto* offsets) {
        using offset_type = std::remove_pointer_t<decltype(offsets)>;
        batch_->data.resize_and_overwrite(end_bound, [&](char* data_out, size_t) noexcept {
          size_t output = start;
          for (size_t column = 0; column < field_count; ++column) {
            const auto field = field_at(column);
            if (!field.empty()) {
              output += transforms_.write_ascii(data_out + output, column, field);
            }
            offsets[column] = static_cast<offset_type>(output);
          }
          return output;
        });
      });
      return true;
    }
    const size_t row_start = batch_->data.size();
    std::string decoded;
    for (size_t column = 0; column < field_count; ++column) {
      const auto field = field_at(column);
      const bool appended = !plain_ascii && encoding_ == csv_encoding::latin1
                                ? append_latin1_transformed_field(column, field, decoded)
                                : transforms_.append(batch_->data, column, field, plain_ascii);
      if (!appended)
        return false;
      batch_->field_offsets.push_back(batch_->data.size());
    }
    if (layout_ == batch_layout::latin1_cleanup) {
      mark_utf8_output(row_start);
    }
    return true;
  }

  bool append_latin1_transformed_field(size_t column, std::string_view field, std::string& decoded) {
    const auto* bytes = reinterpret_cast<const uint8_t*>(field.data());
    if (!transforms_.has_steps(column)) {
      append_latin1(batch_->data, bytes, field.size());
      return true;
    }
    if (transforms_.has_latin1_cleanup(column)) {
      transforms_.append_latin1_cleanup(batch_->data, column, field);
      return true;
    }
    decoded.clear();
    append_latin1(decoded, bytes, field.size());
    return transforms_.append(batch_->data, column, decoded);
  }

  void mark_utf8_output(size_t row_start) {
    const auto* data = reinterpret_cast<const uint8_t*>(batch_->data.data() + row_start);
    if (!is_ascii(data, batch_->data.size() - row_start)) {
      batch_->quoted_rows.resize(batch_->row_offsets.size(), 0);
      batch_->quoted_rows.back() = row_storage::packed_utf8;
    }
  }

  bool supports_quoted_records() const {
    if (layout_ == batch_layout::latin1_cleanup && (filters_.empty() || !transforms_.only_latin1_span_transforms())) {
      return false;
    }
    constexpr size_t max_quoted_projection = 8;
    if (projection_enabled_ && (transform_matched_rows_ || layout_ == batch_layout::latin1_cleanup ||
                                selected_columns_len_ == 0 || selected_columns_len_ > max_quoted_projection)) {
      return false;
    }
    if ((transform_matched_rows_ && layout_ != batch_layout::utf8 && layout_ != batch_layout::latin1_cleanup) ||
        !conjunctive_filters_) {
      return false;
    }
    for (const auto& filter : filters_) {
      // ASCII operands compare identically against UTF-8 and the raw Latin-1 field.
      switch (filter.kind) {
      case row_filter_kind::all_of:
        break;
      case row_filter_kind::equals:
      case row_filter_kind::neq:
      case row_filter_kind::starts_with:
        if (!is_ascii(filter.value, filter.value_len))
          return false;
        break;
      case row_filter_kind::in:
      case row_filter_kind::noin: {
        const size_t start = filter.value_offsets[0];
        const size_t end = filter.value_offsets[filter.value_count];
        if (!is_ascii(filter.values_data + start, end - start))
          return false;
        break;
      }
      default:
        return false;
      }
    }
    return true;
  }

  bool supports_unquoted_batch_records() const {
    return layout_ == batch_layout::latin1_quoted_spans && mode_ == output_mode::batch && !projection_enabled_ &&
           filters_.empty() && !transform_matched_rows_ && fixed_columns_ <= max_fast_record_fields;
  }

  template <bool try_quoted_records = false, quoted_record_output output_fields = quoted_record_output::all_fields>
  void parse(const uint8_t* data, size_t len) {
    if (max_record_bytes_ != 0) {
      if constexpr (try_quoted_records) {
        if (layout_ == batch_layout::latin1_quoted_spans && mode_ == output_mode::batch && quotes_ && !lf_only_) {
          parse_bounded_latin1<output_fields>(data, len);
          return;
        }
      }
      parse_bounded(data, len);
      return;
    }
    // Choose once per input span so unfiltered fields skip the borrowing checks.
    const bool borrow = !filters_.empty() && encoding_ == csv_encoding::utf8;
    if (!quotes_ || lf_only_) {
      if (borrow) {
        parse_dialect_fields<true>(data, len);
      } else {
        parse_dialect_fields<false>(data, len);
      }
    } else if (borrow) {
      parse_fields<try_quoted_records, true, false, true, output_fields>(data, len);
    } else {
      parse_fields<try_quoted_records, false, false, true, output_fields>(data, len);
    }
  }

  template <bool borrow> void parse_dialect_fields(const uint8_t* data, size_t len, size_t* last_row_end = nullptr) {
    if (quotes_) {
      if (lf_only_) {
        parse_fields<false, borrow, true>(data, len, last_row_end);
      } else {
        parse_fields<false, borrow>(data, len, last_row_end);
      }
    } else if (lf_only_) {
      parse_fields<false, borrow, true, false>(data, len, last_row_end);
    } else {
      parse_fields<false, borrow, false, false>(data, len, last_row_end);
    }
  }

  size_t bounded_input_span(const uint8_t* data, size_t len) {
    const size_t span = std::min<uint64_t>(len, max_record_bytes_ - record_bytes_);
    if (span != 0)
      return span;
    if (is_record_terminator(*data, lf_only_) && *data != delimiter_ && !record_.in_quoted_text())
      return 1;
    fail_parse("maxRecordBytes exceeded");
    return 0;
  }

  // Feed at most the remaining record budget to the normal dialect parser. Its actual
  // row boundaries account for escapes, embedded newlines and split CRLF terminators.
  template <bool try_quoted_records = false, quoted_record_output output_fields = quoted_record_output::all_fields>
  void parse_bounded(const uint8_t* data, size_t len) {
    while (len != 0 && !parse_failed_ && !limit_reached()) {
      const size_t span = bounded_input_span(data, len);
      if (span == 0)
        return;
      size_t last_row_end = 0;
      if constexpr (try_quoted_records) {
        parse_fields<true, false, false, true, output_fields>(data, span, &last_row_end);
      } else {
        parse_dialect_fields<false>(data, span, &last_row_end);
      }
      record_bytes_ = last_row_end == 0 ? record_bytes_ + span : span - last_row_end;
      data += span;
      len -= span;
    }
  }

  template <quoted_record_output output_fields> void parse_bounded_latin1(const uint8_t* data, size_t len) {
    if (data == nullptr)
      return;
    const bool try_unquoted_records =
        output_fields == quoted_record_output::all_fields && supports_unquoted_batch_records();
    unsigned misses_left = record_fast_path_miss_limit;
    while (len != 0 && !parse_failed_ && !limit_reached()) {
      const uint8_t first = *data;
      if (record_.after_cr() && record_.resolve_cr(first)) {
        ++data;
        --len;
        continue;
      }

      const bool quoted = first == '"';
      if (record_bytes_ == 0 && !record_.has_record_data() && current_column_ == 0 &&
          (quoted ||
           (try_unquoted_records && rows_to_skip_ == 0 && !is_record_terminator(first) && !capturing_header()))) {
        const size_t payload = std::min<uint64_t>(len, max_record_bytes_);
        size_t available = payload + (payload < len);
        size_t consumed;
        if (quoted) {
          // Only CR at the budget boundary can add a second terminator byte.
          available += available < len && data[payload] == '\r';
          consumed = try_quoted_record<output_fields, true>(data, available);
        } else {
          batch_->quoted_run.flush(batch_->data);
          consumed = try_unquoted_record(data, available);
        }
        if (consumed != 0) {
          data += consumed;
          len -= consumed;
          misses_left = record_fast_path_miss_limit;
          continue;
        }
        if (--misses_left == 0) {
          batch_->quoted_run.flush(batch_->data);
          parse_bounded<true, output_fields>(data, len);
          return;
        }
      }

      // Resume speculation at the next actual record boundary after a fallback.
      batch_->quoted_run.flush(batch_->data);
      const size_t span = bounded_input_span(data, len);
      if (span == 0)
        return;
      size_t row_end = 0;
      parse_fields<false, false, false, true, quoted_record_output::all_fields, true>(data, span, &row_end);
      const size_t consumed = row_end == 0 ? span : row_end;
      record_bytes_ = row_end == 0 ? record_bytes_ + span : 0;
      data += consumed;
      len -= consumed;
    }
  }

  csv_quote_transition resolve_record_quote(uint8_t next, bool lf_only = false) {
    const auto result = record_.resolve_quote(next, delimiter_, strict_quote_syntax_, lf_only);
    if (result == csv_quote_transition::invalid) {
      fail_parse("strict CSV quote syntax error: unescaped quote in quoted field");
    }
    return result;
  }

  template <bool try_quoted_records, bool can_borrow_fields, bool lf_only = false, bool quotes = true,
            quoted_record_output output_fields = quoted_record_output::all_fields, bool stop_after_record = false>
  void parse_fields(const uint8_t* data, size_t len, size_t* last_row_end = nullptr) {
    if (data == nullptr || len == 0) {
      return;
    }

    // A fixed-width count with an empty projection carries only the physical column across writes.
    if (!strict_quote_syntax_ && !skip_empty_lines_ && last_row_end == nullptr && quotes && !lf_only &&
        mode_ == output_mode::count && filters_.empty() &&
        (fixed_columns_ == 0 || (projection_enabled_ && selected_columns_len_ == 0))) {
      parse_count_only(data, len);
      return;
    }

    size_t i = 0;
    // Skipping a rejected tail ignores delimiters, which fixed-width validation needs to count.
    const bool can_skip_rejected_tail = last_row_end == nullptr && quotes && !lf_only && !strict_quote_syntax_ &&
                                        !skip_empty_lines_ && fixed_columns_ == 0;
    unsigned misses_left = record_fast_path_miss_limit;
    csv_batch* const quoted_batch = try_quoted_records && output_fields == quoted_record_output::all_fields &&
                                            layout_ == batch_layout::latin1_quoted_spans && prepared_configuration_ &&
                                            !transform_matched_rows_
                                        ? batch_
                                        : nullptr;
    const bool try_unquoted_records = try_quoted_records && !can_borrow_fields &&
                                      output_fields == quoted_record_output::all_fields &&
                                      supports_unquoted_batch_records();
    unsigned unquoted_misses_left = record_fast_path_miss_limit;
    const auto finish_borrowed_field = [this, data, len](std::string_view field, size_t terminator_index,
                                                         bool can_skip_tail) -> size_t {
      record_.consume_unquoted_span();
      const uint8_t terminator = data[terminator_index];
      size_t next_index = terminator_index + 1;
      if (terminator == delimiter_) {
        finish_field(field);
        record_.start_next_field();
        if (can_skip_tail && row_filter_rejected()) {
          next_index += skip_rejected_row_tail(data + next_index, len - next_index);
        }
        return next_index;
      }

      finish_row(field, terminator);
      return next_index;
    };
    if (can_skip_rejected_tail && row_filter_rejected()) {
      i = skip_rejected_row_tail(data, len);
    }
    while (i < len) {
      if (quotes && record_.in_quotes()) {
        if (record_.quote_pending()) {
          switch (resolve_record_quote(data[i], lf_only)) {
          case csv_quote_transition::escaped:
            append_decoded_byte('"');
            ++i;
            continue;
          case csv_quote_transition::invalid:
            return;
          case csv_quote_transition::closed:
            break;
          }
        } else {
          const size_t quote = find_byte_simd(data + i, len - i, '"');
          const size_t span = quote == npos ? len - i : quote;
          append_decoded_span(data + i, span);
          i += span;

          if (i < len && data[i] == '"') {
            record_.defer_quote();
            ++i;
          }
          continue;
        }
      }

      const uint8_t byte = data[i];
      if (!lf_only && record_.after_cr() && record_.resolve_cr(byte)) {
        ++i;
        if (last_row_end != nullptr)
          *last_row_end = i;
        continue;
      }

      if (byte != '"' && quoted_batch != nullptr) {
        quoted_batch->quoted_run.flush(quoted_batch->data);
      }

      if (byte != '"' && try_unquoted_records && unquoted_misses_left != 0 && !record_.has_record_data() &&
          current_column_ == 0 && rows_to_skip_ == 0 && !is_record_terminator(byte, lf_only) && !capturing_header()) {
        if (const size_t consumed = try_unquoted_record(data + i, len - i)) {
          i += consumed;
          if (last_row_end != nullptr)
            *last_row_end = i;
          if (parse_failed_ || limit_reached())
            return;
          unquoted_misses_left = record_fast_path_miss_limit;
          continue;
        }
        --unquoted_misses_left;
      }

      if (byte == delimiter_) {
        finish_field(pending_row_.field);
        record_.start_next_field();
        ++i;
        if (can_skip_rejected_tail && row_filter_rejected()) {
          i += skip_rejected_row_tail(data + i, len - i);
        }
        continue;
      }

      if (is_record_terminator(byte, lf_only)) {
        if (last_row_end != nullptr)
          *last_row_end = i + 1;
        if (!finish_row(pending_row_.field, byte) || stop_after_record) {
          return;
        }
        ++i;
        continue;
      }

      if (quotes && byte == '"' && record_.at_field_start()) {
        if constexpr (try_quoted_records) {
          if (misses_left != 0 && !record_.has_record_data() && current_column_ == 0) {
            const size_t consumed = try_quoted_record<output_fields, true>(data + i, len - i);
            if (consumed != 0) {
              i += consumed;
              if (last_row_end != nullptr)
                *last_row_end = i;
              if (parse_failed_ || limit_reached()) {
                return;
              }
              misses_left = record_fast_path_miss_limit;
              continue;
            }
            if (quoted_batch != nullptr) {
              quoted_batch->quoted_run.flush(quoted_batch->data);
            }
            // Repeated misses would scan escaped or mixed-format records twice.
            // Keep the original coordinates when recording the boundary of a bounded span.
            if (--misses_left == 0 && last_row_end == nullptr) {
              return parse_fields<false, can_borrow_fields>(data + i, len - i);
            }
          }
        }
        const size_t close_quote = find_complete_quoted_field_close<lf_only>(data + i, len - i);
        if (close_quote != npos) {
          const size_t terminator_index = i + close_quote + 1;
          if (can_borrow_fields && !complete_quoted_field_has_escape_ && can_borrow_current_filter_field()) {
            const std::string_view field(reinterpret_cast<const char*>(data + i + 1), close_quote - 1);
            i = finish_borrowed_field(field, terminator_index, can_skip_rejected_tail);
            if (parse_failed_ || limit_reached()) {
              return;
            }
            continue;
          }

          if (!append_complete_quoted_field(data + i, close_quote)) {
            return;
          }
          const uint8_t terminator = data[terminator_index];
          if (terminator == delimiter_) {
            finish_field(pending_row_.field);
            record_.start_next_field();
            i = terminator_index + 1;
            if (can_skip_rejected_tail && row_filter_rejected()) {
              i += skip_rejected_row_tail(data + i, len - i);
            }
            continue;
          }
          if (is_record_terminator(terminator, lf_only)) {
            if (last_row_end != nullptr)
              *last_row_end = terminator_index + 1;
            if (!finish_row(pending_row_.field, terminator) || stop_after_record) {
              return;
            }
            i = terminator_index + 1;
            continue;
          }
          i = terminator_index;
          continue;
        }

        record_.open_quote();
        ++i;
        continue;
      }

      if (strict_quote_syntax_ && byte == '"') {
        fail_parse("strict CSV quote syntax error: unescaped quote in unquoted field");
        return;
      }

      const size_t span = find_plain_span<lf_only>(data + i, len - i);
      if (can_borrow_fields && can_borrow_current_filter_field() && span < len - i &&
          is_quoted_field_terminator(data[i + span], delimiter_, lf_only)) {
        const std::string_view field(reinterpret_cast<const char*>(data + i), span);
        i = finish_borrowed_field(field, i + span, can_skip_rejected_tail);
        if (parse_failed_ || limit_reached()) {
          return;
        }
        continue;
      }
      append_plain_span(data + i, span, len - i);
      i += span;
    }
  }

  size_t skip_rejected_row_tail(const uint8_t* data, size_t len) {
    // A definitive false result cannot be changed by later fields. Retain the tolerant
    // quote state while skipping their boundaries; strict syntax still uses parse().
    size_t consumed = len;
    const bool unfinished = scan_csv_row_ends<false>(data, len, delimiter_, 0, record_, [&](uint64_t row_end) {
      consumed = static_cast<size_t>(row_end);
      return false;
    });
    if (!unfinished) {
      finish_row(pending_row_.field, record_.after_cr() ? '\r' : '\n');
    }
    return consumed;
  }

  void parse_count_only(const uint8_t* data, size_t len) {
    const uint64_t before = emitted_rows_;
    auto state = record_;
    if (fixed_columns_ != 0) {
      scan_csv_row_ends<false>(
          data, len, delimiter_, 0, state,
          [&](uint64_t) {
            if (current_column_ != fixed_columns_ - 1) {
              fail_parse("fixed row column count mismatch");
              return false;
            }
            current_column_ = 0;
            ++physical_rows_;
            if (rows_to_skip_ != 0) {
              --rows_to_skip_;
            } else {
              record_emitted_row();
            }
            return !limit_reached();
          },
          &current_column_);
    } else if (rows_left_ == std::numeric_limits<uint64_t>::max()) {
      csv_row_counter on_row_end{emitted_rows_, current_column_};
      scan_csv_row_ends<false, true>(data, len, delimiter_, 0, state, on_row_end);
    } else {
      scan_csv_row_ends<false>(data, len, delimiter_, 0, state, [&](uint64_t) {
        current_column_ = 0;
        record_emitted_row();
        return !limit_reached();
      });
    }
    if (fixed_columns_ == 0)
      physical_rows_ += emitted_rows_ - before;
    record_ = state;
  }

  template <bool lf_only = false> size_t find_plain_span(const uint8_t* data, size_t len) const {
    const size_t found = strict_quote_syntax_ ? find_strict_plain_special_simd(data, len, delimiter_)
                                              : find_plain_special_simd<lf_only>(data, len, delimiter_);
    return found == npos ? len : found;
  }

  template <bool lf_only = false>
  HWY_ATTR size_t find_complete_quoted_field_close(const uint8_t* data, size_t len) const {
    complete_quoted_field_has_escape_ = false;

    const hn::CappedTag<uint8_t, 64> du8;
    const size_t lanes = hn::Lanes(du8);
    const auto quote_v = hn::Set(du8, static_cast<uint8_t>('"'));
    size_t i = 1;

    while (i + lanes <= len) {
      const auto bytes = hn::LoadU(du8, data + i);
      uint64_t quote_bits = hn::BitsFromMask(du8, hn::Eq(bytes, quote_v));
      if (quote_bits == 0) {
        i += lanes;
        continue;
      }

      while (quote_bits != 0) {
        const size_t lane = hwy::Num0BitsBelowLS1Bit_Nonzero64(quote_bits);
        const size_t quote = i + lane;
        if (quote + 1 >= len) {
          return npos;
        }

        const uint8_t next = data[quote + 1];
        if (next == '"') {
          complete_quoted_field_has_escape_ = true;
          if (quote + 2 > i + lanes) {
            i = quote + 2;
            goto continue_outer;
          }
          quote_bits = clear_mask_bits_through(quote_bits, lane + 1);
          continue;
        }
        if (is_quoted_field_terminator(next, delimiter_, lf_only)) {
          return quote;
        }
        return npos;
      }

      i += lanes;
    continue_outer:
      continue;
    }

    while (i < len) {
      if (data[i] != '"') {
        ++i;
        continue;
      }

      if (i + 1 >= len) {
        return npos;
      }

      const uint8_t next = data[i + 1];
      if (next == '"') {
        complete_quoted_field_has_escape_ = true;
        i += 2;
        continue;
      }
      if (is_quoted_field_terminator(next, delimiter_, lf_only)) {
        return i;
      }
      return npos;
    }

    return npos;
  }

  void append_latin1_batch_span(const uint8_t* data, size_t len) {
    if (len != 0) {
      append_latin1(pending_row_.field, data, len);
    }
  }

  void append_latin1_batch_quoted_field(const uint8_t* data, size_t close_quote) {
    record_.consume_unquoted_span();

    if (!complete_quoted_field_has_escape_) {
      append_latin1(pending_row_.field, data + 1, close_quote - 1);
      return;
    }

    size_t segment_start = 1;
    for (size_t i = 1; i < close_quote; ++i) {
      if (data[i] == '"' && i + 1 < close_quote && data[i + 1] == '"') {
        append_latin1(pending_row_.field, data + segment_start, i - segment_start);
        pending_row_.field.push_back('"');
        ++i;
        segment_start = i + 1;
      }
    }
    append_latin1(pending_row_.field, data + segment_start, close_quote - segment_start);
  }

  void append_decoded_byte(uint8_t byte) { append_decoded_span(&byte, 1); }

  bool can_borrow_current_filter_field() const {
    return is_filter_column(current_column_) && encoding_ == csv_encoding::utf8 && record_.at_field_start() &&
           pending_row_.field.empty() && pending_row_.active_field_owner == field_owner::parser &&
           !row_filter_rejected();
  }

  void append_plain_span(const uint8_t* data, size_t len, size_t remaining) {
    if (len == 0) {
      return;
    }
    const bool to_arena = can_append_complete_plain_field_to_arena(len, remaining);
    record_.consume_unquoted_span();
    if (to_arena) {
      append_utf8_span_to_arena(data, len);
      return;
    }

    append_decoded_span(data, len);
  }

  void append_decoded_span(const uint8_t* data, size_t len) {
    if (len == 0) {
      return;
    }
    if (!should_capture_current_field()) {
      return;
    }

    if (encoding_ == csv_encoding::utf8 || transforms_.has_latin1_cleanup(current_column_)) {
      pending_row_.field.append(reinterpret_cast<const char*>(data), len);
      return;
    }

    append_latin1(pending_row_.field, data, len);
  }

  bool can_append_complete_plain_field_to_arena(size_t len, size_t remaining) const {
    return !capturing_header() && mode_ == output_mode::batch && encoding_ == csv_encoding::utf8 && batch_ != nullptr &&
           (!use_deferred_rows() || can_append_direct_projection_to_arena()) && record_.at_field_start() &&
           pending_row_.field.empty() && pending_row_.active_field_owner == field_owner::parser && len < remaining;
  }

  bool can_append_direct_projection_to_arena() const {
    return direct_projection_ && !row_filter_rejected() && should_store_current_field() &&
           !is_filter_column(current_column_);
  }

  void append_utf8_span_to_arena(const uint8_t* data, size_t len) {
    pending_row_.active_field_owner = field_owner::batch;
    batch_->data.append(reinterpret_cast<const char*>(data), len);
  }

  bool append_complete_quoted_field(const uint8_t* data, size_t close_quote) {
    record_.consume_unquoted_span();

    if (!should_capture_current_field()) {
      return true;
    }

    if (!capturing_header() && encoding_ == csv_encoding::utf8 && mode_ == output_mode::batch && batch_ != nullptr &&
        (!use_deferred_rows() || can_append_direct_projection_to_arena()) && pending_row_.field.empty() &&
        pending_row_.active_field_owner == field_owner::parser) {
      pending_row_.active_field_owner = field_owner::batch;
      return append_quoted_payload(batch_->data, data + 1, close_quote - 1);
    }

    if (encoding_ == csv_encoding::utf8) {
      return append_quoted_payload(pending_row_.field, data + 1, close_quote - 1);
    }

    append_quoted_field_to_field_buffer(data, close_quote);
    return true;
  }

  bool append_quoted_payload(std::string& destination, const uint8_t* data, size_t len) {
    const auto* input = reinterpret_cast<const char*>(data);
    if (!complete_quoted_field_has_escape_) {
      destination.append(input, len);
      return true;
    }

    const size_t start = destination.size();
    if (len > destination.max_size() - start) {
      fail_parse("CSV field exceeds the maximum output size");
      return false;
    }
    destination.resize_and_overwrite(start + len, [=](char* out, size_t) noexcept {
      const char* cursor = input;
      const char* const end = input + len;
      char* output = out + start;
      // The closing-quote scan guarantees every quote within this payload is doubled.
      while (cursor != end) {
        if (*cursor != '"') {
          const auto remaining = static_cast<size_t>(end - cursor);
          const auto* quote = static_cast<const char*>(std::memchr(cursor, '"', remaining));
          const auto span = quote != nullptr ? static_cast<size_t>(quote - cursor) : remaining;
          copy_field_bytes(output, cursor, span);
          output += span;
          if (quote == nullptr) {
            break;
          }
          cursor = quote;
        }
        *output++ = '"';
        cursor += 2;
      }
      return static_cast<size_t>(output - out);
    });
    return true;
  }

  void append_quoted_field_to_field_buffer(const uint8_t* data, size_t close_quote) {
    if (!complete_quoted_field_has_escape_) {
      append_decoded_span(data + 1, close_quote - 1);
      return;
    }

    size_t segment_start = 1;
    for (size_t i = 1; i < close_quote; ++i) {
      if (data[i] == '"' && i + 1 < close_quote && data[i + 1] == '"') {
        append_decoded_span(data + segment_start, i - segment_start);
        append_decoded_byte('"');
        ++i;
        segment_start = i + 1;
      }
    }
    append_decoded_span(data + segment_start, close_quote - segment_start);
  }

  void finish_latin1_batch_field() {
    if (pending_row_.unprojected_fields_owner == field_owner::parser) {
      pending_row_.deferred_fields.append(pending_row_.field);
    } else {
      batch_->data.append(pending_row_.field);
      batch_->field_offsets.push_back(batch_->data.size());
    }
    pending_row_.clear_active_field();
    ++current_column_;
  }

  void finish_latin1_batch_offsets(bool strict) {
    if (strict && !valid_strict_width(current_column_))
      return;

    batch_->row_offsets.push_back(batch_->field_offsets.size() - 1);
  }

  bool finish_latin1_batch_row(bool strict, uint8_t terminator) {
    if (!record_.has_record_data() && skip_empty_lines_) {
      skip_empty_record();
      record_.finish_record(terminator);
      return true;
    }

    finish_latin1_batch_field();
    if (pending_row_.unprojected_fields_owner == field_owner::parser &&
        !append_deferred_fields(pending_row_.deferred_fields.active())) {
      return false;
    }
    finish_latin1_batch_offsets(strict);
    if (parse_failed_) {
      if (record_.has_record_data()) {
        record_.start_next_field();
      }
      return false;
    }
    if (rows_to_skip_ != 0) {
      --rows_to_skip_;
      discard_batch_row();
    } else {
      record_emitted_row();
    }
    ++physical_rows_;
    reset_row_state();
    const bool more = !limit_reached();
    record_.finish_record(more ? terminator : '\n');
    return more;
  }

  template <typename Field> void finish_field(Field& field) {
    if (capturing_header()) {
      if (!skipped_header_)
        skipped_header_ = std::make_unique<csv_batch>();
      skipped_header_->data.append(field);
      skipped_header_->field_offsets.push_back(skipped_header_->data.size());
    }
    if (use_deferred_rows()) {
      finish_deferred_field(field);
    } else if (mode_ == output_mode::batch && batch_ != nullptr) {
      if (pending_row_.active_field_owner == field_owner::parser) {
        batch_->data.append(field);
      }
      batch_->field_offsets.push_back(batch_->data.size());
    }
    pending_row_.clear_active_field();
    ++current_column_;
  }

  template <typename Field> bool finish_row(Field& field, uint8_t terminator) {
    if (!record_.has_record_data() && skip_empty_lines_) {
      skip_empty_record();
    } else {
      finish_field(field);
      // Count every physical field before deciding whether to emit the row.
      if (fixed_columns_ != 0 && current_column_ != fixed_columns_) {
        fail_parse("fixed row column count mismatch", current_column_);
      } else if (!strict_quote_syntax_ || valid_strict_width(current_column_)) {
        if (capturing_header()) {
          header_record_ = physical_rows_ + 1;
          skipped_header_->row_offsets.push_back(current_column_);
        }
        emit_matching_row();
        ++physical_rows_;
      }
      reset_row_state();
    }
    const bool more = !parse_failed_ && !limit_reached();
    record_.finish_record(more ? terminator : '\n');
    return more;
  }

  void emit_matching_row() {
    const bool skipping = rows_to_skip_ != 0;
    if (skipping) {
      --rows_to_skip_;
    }
    const bool emit_row = (!skipping || (capture_header_ && skipped_rows() == 1)) && row_matches_filters();
    if (mode_ == output_mode::batch && emit_row) {
      if (direct_projection_) {
        commit_direct_projection_row();
      } else if (use_deferred_rows()) {
        commit_deferred_batch_row();
      } else {
        finish_batch_row();
      }
      if (skipping && !parse_failed_) {
        discard_batch_row();
      }
    } else if (mode_ == output_mode::batch && (skipping || direct_projection_)) {
      // Row reset discards the parser-owned prefix and deferred fields.
      batch_->truncate_pending_fields();
    }
    if (emit_row && !skipping) {
      record_emitted_row();
    }
  }

  void discard_batch_row() {
    if (capture_header_ && skipped_rows() == 1) {
      // Schema validation needs the original header even when no row is returned.
      skipped_header_ = std::make_unique<csv_batch>();
      skipped_header_->data.swap(batch_->data);
      skipped_header_->row_offsets.swap(batch_->row_offsets);
      skipped_header_->field_offsets.widen().swap(batch_->field_offsets.widen());
      return;
    }
    batch_->row_offsets.pop_back();
    batch_->truncate_pending_fields();
  }

  bool use_deferred_rows() const {
    return projection_enabled_ || !filters_.empty() || pending_row_.unprojected_fields_owner == field_owner::parser;
  }

  bool should_capture_current_field() const {
    if (capturing_header())
      return true;
    if (row_filter_rejected()) {
      return false;
    }

    if (mode_ == output_mode::count) {
      return is_filter_column(current_column_);
    }

    if (!use_deferred_rows()) {
      return true;
    }

    return should_store_current_field() || is_filter_column(current_column_);
  }

  bool is_filter_column(size_t column) const {
    return column < first_filter_by_column_.size() &&
           first_filter_by_column_[column] != std::numeric_limits<uint32_t>::max();
  }

  bool should_store_current_field() const {
    return !projection_enabled_ || selected_output_index(current_column_) != no_selected_output;
  }

  bool row_filter_rejected() const {
    return conjunctive_filters_ ? flat_filter_rejected_ : filter_program_truth_ == filter_truth::false_value;
  }

  bool can_use_direct_projection() const {
    if (!allow_direct_projection_ || mode_ != output_mode::batch) {
      return false;
    }

    if (!projection_enabled_) {
      return !filters_.empty();
    }

    if (selected_columns_len_ == 0) {
      return false;
    }

    uint32_t previous = 0;
    for (size_t i = 0; i < selected_columns_len_; ++i) {
      const uint32_t column = selected_columns_[i];
      if (i != 0 && column <= previous) {
        return false;
      }
      previous = column;
    }
    return true;
  }

  uint16_t selected_output_index(size_t column) const {
    return column < selected_output_by_column_.size() ? selected_output_by_column_[column] : no_selected_output;
  }

  template <typename Field> void finish_deferred_field(Field& field) {
    if (direct_projection_) {
      finish_direct_projection_field(field);
      return;
    }

    evaluate_current_field_filters(field);

    if (mode_ != output_mode::batch) {
      return;
    }

    if (row_filter_rejected()) {
      return;
    }

    if (!projection_enabled_) {
      pending_row_.deferred_fields.append(field);
      return;
    }

    const uint16_t output_index = selected_output_index(current_column_);
    if (output_index != no_selected_output) {
      pending_row_.projected_fields[output_index] = field;
    }
  }

  template <typename Field> void finish_direct_projection_field(const Field& field) {
    evaluate_current_field_filters(field);

    if (batch_ == nullptr || row_filter_rejected() || !should_store_current_field()) {
      return;
    }

    if (pending_row_.active_field_owner == field_owner::parser) {
      // A buffered field can extend the carried prefix until the first field is written to this batch.
      if (pending_row_.has_packed_prefix() && batch_->field_offsets.size() == 1) {
        pending_row_.append_to_prefix(field);
        return;
      }
      batch_->data.append(field);
    }
    batch_->field_offsets.push_back(batch_->data.size());
  }

  void commit_direct_projection_row() {
    pending_row_.restore_packed_prefix(*batch_);
    const size_t field_count = batch_->field_offsets.size() - 1 - batch_->committed_field_count();
    for (size_t index = field_count; index < selected_columns_len_; ++index) {
      batch_->field_offsets.push_back(batch_->data.size());
    }
    finish_batch_row();
  }

  void defer_direct_projection_carry() {
    if (!pending_row_.has_packed_prefix()) {
      return;
    }

    // Per-write configuration can switch a carried row to the general deferred path.
    pending_row_.visit_packed_fields([&](size_t index, std::string_view field) {
      if (projection_enabled_) {
        if (index < pending_row_.projected_fields.size()) {
          pending_row_.projected_fields[index].assign(field);
        }
      } else {
        pending_row_.deferred_fields.append(field);
      }
    });
    if (!projection_enabled_) {
      pending_row_.unprojected_fields_owner = field_owner::parser;
    }
    pending_row_.discard_packed_prefix();
  }

  template <typename Field> void evaluate_current_field_filters(const Field& field) {
    if (row_filter_rejected()) {
      return;
    }
    if (!is_filter_column(current_column_)) {
      return;
    }

    // Deferred transforms and private row materialization can keep the original bytes.
    // Predicates always consume the untransformed UTF-8 value.
    const bool raw_latin1 = layout_ == batch_layout::latin1 || layout_ == batch_layout::latin1_quoted_spans ||
                            transforms_.has_latin1_cleanup(current_column_);
    if (raw_latin1) {
      utf8_filter_field_.clear();
      append_latin1(utf8_filter_field_, reinterpret_cast<const uint8_t*>(field.data()), field.size());
    }
    const std::string_view filter_field = raw_latin1 ? std::string_view(utf8_filter_field_) : std::string_view(field);
    bool changed = false;
    for (uint32_t filter_index = first_filter_by_column_[current_column_];
         filter_index != std::numeric_limits<uint32_t>::max(); filter_index = next_filter_[filter_index]) {
      const bool matched = field_matches_filter(filter_index, filter_field);
      changed = changed || !row_filter_seen_[filter_index] || row_filter_matched_[filter_index] != matched;
      row_filter_seen_[filter_index] = true;
      row_filter_matched_[filter_index] = matched;
      if (conjunctive_filters_ && !matched) {
        flat_filter_rejected_ = true;
      }
    }
    if (changed && !conjunctive_filters_ && filter_program_truth_ == filter_truth::unknown) {
      filter_program_truth_ = evaluate_filter_program();
    }
  }

  bool row_matches_filters() {
    if (!conjunctive_filters_) {
      if (filter_program_truth_ == filter_truth::unknown) {
        filter_program_truth_ = evaluate_filter_program();
      }
      return filter_program_truth_ == filter_truth::true_value;
    }
    for (size_t index = 0; index < filters_.size(); ++index) {
      if (is_boolean_operator(filters_[index].kind)) {
        continue;
      }
      if (!row_filter_seen_[index] || !row_filter_matched_[index]) {
        return false;
      }
    }
    return true;
  }

  filter_truth evaluate_filter_program() {
    size_t depth = 0;
    for (size_t index = 0; index < filters_.size(); ++index) {
      const auto kind = filters_[index].kind;
      if (!is_boolean_operator(kind)) {
        filter_truth_stack_[depth++] = !row_filter_seen_[index]     ? filter_truth::unknown
                                       : row_filter_matched_[index] ? filter_truth::true_value
                                                                    : filter_truth::false_value;
        continue;
      }

      const size_t operand_count = filters_[index].column;
      const size_t first_operand = depth - operand_count;
      if (kind == row_filter_kind::negate) {
        auto& value = filter_truth_stack_[first_operand];
        if (value == filter_truth::true_value) {
          value = filter_truth::false_value;
        } else if (value == filter_truth::false_value) {
          value = filter_truth::true_value;
        }
        depth = first_operand + 1;
        continue;
      }

      filter_truth result = kind == row_filter_kind::all_of ? filter_truth::true_value : filter_truth::false_value;
      for (size_t operand = first_operand; operand < depth; ++operand) {
        const auto value = filter_truth_stack_[operand];
        if (kind == row_filter_kind::all_of) {
          if (value == filter_truth::false_value) {
            result = filter_truth::false_value;
            break;
          }
          if (value == filter_truth::unknown) {
            result = filter_truth::unknown;
          }
          continue;
        }
        if (value == filter_truth::true_value) {
          result = filter_truth::true_value;
          break;
        }
        if (value == filter_truth::unknown) {
          result = filter_truth::unknown;
        }
      }
      filter_truth_stack_[first_operand] = result;
      depth = first_operand + 1;
    }
    return filter_truth_stack_[0];
  }

  bool field_matches_filter(size_t filter_index, std::string_view field) const {
    const auto& filter = filters_[filter_index];
    switch (filter.kind) {
    case row_filter_kind::equals:
      return field_equals_filter(field, filter.value, filter.value_len);
    case row_filter_kind::in:
      return field_in_filter(field, filter, in_filter_caches_[filter_index]);
    case row_filter_kind::neq:
      return !field_equals_filter(field, filter.value, filter.value_len);
    case row_filter_kind::noin:
      return !field_in_filter(field, filter, in_filter_caches_[filter_index]);
    case row_filter_kind::starts_with:
      return field_starts_with_filter(field, filter);
    case row_filter_kind::regex: {
      const auto& expression = regex_filter_caches_[filter_index].expression;
      return expression != nullptr &&
             re2::RE2::PartialMatch(absl::string_view(field.data(), field.size()), *expression);
    }
    case row_filter_kind::none:
      return true;
    case row_filter_kind::all_of:
    case row_filter_kind::any_of:
    case row_filter_kind::negate:
      return false;
    }
    return false;
  }

  bool field_equals_filter(std::string_view field, const uint8_t* value, size_t value_len) const {
    if (field.size() != value_len) {
      return false;
    }
    if (value_len == 0) {
      return true;
    }
    return std::memcmp(field.data(), value, value_len) == 0;
  }

  bool field_in_filter(std::string_view field, const row_filter& filter, const in_filter_cache& cache) const {
    if (filter.value_offsets == nullptr) {
      return false;
    }
    if (cache.use_set) {
      return cache.value_set.find(field) != cache.value_set.end();
    }
    for (size_t index = 0; index < filter.value_count; ++index) {
      const uint32_t start = filter.value_offsets[index];
      const uint32_t end = filter.value_offsets[index + 1];
      const uint8_t* value = filter.values_data == nullptr ? nullptr : filter.values_data + start;
      if (field_equals_filter(field, value, end - start)) {
        return true;
      }
    }
    return false;
  }

  bool field_starts_with_filter(std::string_view field, const row_filter& filter) const {
    if (field.size() < filter.value_len) {
      return false;
    }
    if (filter.value_len == 0) {
      return true;
    }
    return std::memcmp(field.data(), filter.value, filter.value_len) == 0;
  }

  void commit_deferred_batch_row() {
    if (batch_ == nullptr) {
      return;
    }

    const auto fields = projection_enabled_ ? std::span<const std::string>(pending_row_.projected_fields)
                                            : pending_row_.deferred_fields.active();
    if (transform_matched_rows_) {
      const size_t row_start = batch_->data.size();
      for (size_t i = 0; i < fields.size(); ++i) {
        const size_t column = projection_enabled_ ? selected_columns_[i] : i;
        if (column < current_column_) {
          if (transforms_.has_latin1_cleanup(column)) {
            transforms_.append_latin1_cleanup(batch_->data, column, fields[i]);
          } else if (!transforms_.append(batch_->data, column, fields[i])) {
            fail_parse("invalid field transform");
            return;
          }
        }
        batch_->field_offsets.push_back(batch_->data.size());
      }
      if (layout_ == batch_layout::latin1_cleanup) {
        mark_utf8_output(row_start);
      }
    } else if (!append_deferred_fields(fields)) {
      return;
    }
    finish_batch_row();
  }

  [[clang::always_inline]] bool append_deferred_fields(std::span<const std::string> fields) {
    // For narrow rows, another pass over the fields costs more than the individual appends.
    constexpr size_t max_append_fields = 8;
    if (fields.size() > max_append_fields) {
      return pack_deferred_fields(fields);
    }
    for (const auto& field : fields) {
      batch_->data.append(field);
      batch_->field_offsets.push_back(batch_->data.size());
    }
    return true;
  }

  // Keep the bulk path out of the narrow append loop's callers.
  [[clang::noinline]] bool pack_deferred_fields(std::span<const std::string> fields) {
    const size_t start = batch_->data.size();
    const size_t maximum = batch_->data.max_size();
    size_t end = start;
    for (const auto& field : fields) {
      if (field.size() > maximum - end) {
        fail_parse("CSV batch exceeds the maximum output size");
        return false;
      }
      end += field.size();
    }

    const size_t first = batch_->field_offsets.size();
    if (fields.size() > batch_->field_offsets.max_size() - first) {
      fail_parse("CSV batch exceeds the maximum output field count");
      return false;
    }
    batch_->field_offsets.append(fields.size(), end, [&](auto* offsets) {
      using offset_type = std::remove_pointer_t<decltype(offsets)>;
      batch_->data.resize_and_overwrite(end, [&](char* output, size_t) noexcept {
        size_t cursor = start;
        for (size_t i = 0; i < fields.size(); ++i) {
          const auto& field = fields[i];
          copy_field_bytes(output + cursor, field.data(), field.size());
          cursor += field.size();
          offsets[i] = static_cast<offset_type>(cursor);
        }
        return cursor;
      });
    });
    return true;
  }

  void reset_row_state() {
    current_column_ = 0;
    std::fill(row_filter_seen_.begin(), row_filter_seen_.end(), false);
    std::fill(row_filter_matched_.begin(), row_filter_matched_.end(), false);
    pending_row_.clear_completed_fields(transform_matched_rows_ ? field_owner::parser : field_owner::batch);
    filter_program_truth_ = filter_truth::unknown;
    flat_filter_rejected_ = false;
  }

  void spill_pending_row() {
    if (batch_ == nullptr || !record_.has_record_data()) {
      return;
    }
    if (direct_projection_) {
      pending_row_.spill_packed_fields(*batch_);
    } else if (use_deferred_rows()) {
      // The parser already owns the pending fields.
      return;
    } else {
      pending_row_.spill_unprojected_fields(*batch_);
    }
    pending_row_.spill_active_field(*batch_);
    batch_->truncate_pending_fields();
  }

  void finish_batch_row() {
    if (batch_ == nullptr) {
      return;
    }

    batch_->row_offsets.push_back(batch_->field_offsets.size() - 1);
  }

  bool valid_strict_width(size_t field_count) {
    if (!strict_expected_columns_seen_) {
      strict_expected_columns_ = field_count;
      strict_expected_columns_seen_ = true;
    } else if (field_count != strict_expected_columns_) {
      fail_parse("strict CSV row column count mismatch", field_count);
      return false;
    }
    return true;
  }

  template <bool latin1_batch = false> void finish_stream() {
    switch (record_.at_eof(strict_quote_syntax_)) {
    case csv_eof_action::unterminated_quote:
      fail_parse("strict CSV quote syntax error: unterminated quoted field");
      break;
    case csv_eof_action::finish_record:
      if constexpr (latin1_batch) {
        finish_latin1_batch_row(strict_quote_syntax_, '\n');
      } else {
        finish_row(pending_row_.field, '\n');
      }
      break;
    case csv_eof_action::none:
      if (rows_to_skip_ != 0 && skip_state_.has_record_data()) {
        --rows_to_skip_;
        skip_state_ = {};
      }
      break;
    }
  }

  void fail_parse(const char* message) { fail_parse(message, current_column_ + 1); }

  void fail_parse(const char* message, size_t field) {
    error_ =
        std::string(message) + " at record " + std::to_string(physical_rows_ + 1) + ", field " + std::to_string(field);
    parse_failed_ = true;
  }

  static uint32_t checked_u32(size_t value) {
    if (value > std::numeric_limits<uint32_t>::max()) {
      return std::numeric_limits<uint32_t>::max();
    }
    return static_cast<uint32_t>(value);
  }

  csv_encoding encoding_;
  uint8_t delimiter_;
  const batch_layout layout_;
  const bool quotes_;
  const bool lf_only_;
  std::string utf8_filter_field_;
  output_mode mode_ = output_mode::batch;
  csv_batch* batch_ = nullptr;
  std::unique_ptr<csv_batch> recycled_batch_;
  bool configuration_initialized_ = false;
  bool prepared_configuration_ = false;
  field_transforms transforms_;
  std::vector<uint32_t> quoted_cleanup_columns_;
  std::vector<uint32_t> quoted_digit_columns_;
  bool transform_matched_rows_ = false;
  bool prepared_direct_projection_ = false;
  bool prepared_quoted_records_ = false;
  bool transformed_quoted_spans_ = false;
  size_t filtered_batch_input_len_ = 0;
  size_t filtered_batch_data_size_ = 0;
  size_t filtered_batch_field_count_ = 0;
  size_t filtered_batch_row_count_ = 0;
  bool defer_quoted_offsets_ = false;
  std::vector<uint32_t> owned_selected_columns_;
  std::vector<uint8_t> owned_filter_values_;
  std::vector<uint32_t> owned_filter_offsets_;
  const uint32_t* selected_columns_ = nullptr;
  size_t selected_columns_len_ = 0;
  std::vector<uint16_t> selected_output_by_column_;
  bool projection_enabled_ = false;
  bool direct_projection_ = false;
  bool strict_quote_syntax_ = false;
  bool capture_physical_header_ = false;
  bool skip_empty_lines_ = false;
  uint64_t physical_rows_ = 0;
  uint64_t empty_rows_ = 0;
  uint64_t header_record_ = 0;
  uint64_t max_record_bytes_ = 0;
  uint64_t record_bytes_ = 0;
  uint32_t fixed_columns_ = 0;
  size_t strict_expected_columns_ = 0;
  bool strict_expected_columns_seen_ = false;
  bool parse_failed_ = false;
  std::vector<row_filter> filters_;
  std::vector<uint32_t> first_filter_by_column_;
  std::vector<uint32_t> next_filter_;
  partial_csv_row pending_row_;
  std::string raw_record_carry_;
  std::optional<std::array<uint16_t, max_raw_pair_values>> raw_pair_values_;
  std::vector<in_filter_cache> in_filter_caches_;
  std::vector<regex_filter_cache> regex_filter_caches_;
  std::string error_;
  csv_record_state record_;
  size_t current_column_ = 0;
  std::vector<bool> row_filter_seen_;
  std::vector<bool> row_filter_matched_;
  std::vector<filter_truth> filter_truth_stack_;
  filter_truth filter_program_truth_ = filter_truth::unknown;
  bool flat_filter_rejected_ = false;
  bool conjunctive_filters_ = true;
  mutable bool complete_quoted_field_has_escape_ = false;
  bool allow_direct_projection_ = false;
  uint64_t emitted_rows_ = 0;
  uint64_t initial_skip_ = 0;
  uint64_t initial_limit_ = std::numeric_limits<uint64_t>::max();
  uint64_t rows_to_skip_ = 0;
  uint64_t rows_left_ = std::numeric_limits<uint64_t>::max();
  csv_record_state skip_state_;
  bool capture_header_ = false;
  std::unique_ptr<csv_batch> skipped_header_;
};

csv_parser* checked_parser(void* parser) { return static_cast<csv_parser*>(parser); }

csv_batch* checked_batch(void* batch) { return static_cast<csv_batch*>(batch); }

// One background write can run while the caller consumes the previous batch.
// The caller owns the parser and may inspect it only between take and submit.
class csv_batch_pipeline {
public:
  static std::unique_ptr<csv_batch_pipeline> start(csv_parser& parser, bool compact_offsets) {
    auto pipeline = std::unique_ptr<csv_batch_pipeline>(new (std::nothrow) csv_batch_pipeline(parser, compact_offsets));
    if (!pipeline || pthread_create(&pipeline->thread_, nullptr, run, pipeline.get()) != 0) {
      return nullptr;
    }
    pipeline->started_ = true;
    return pipeline;
  }

  ~csv_batch_pipeline() {
    if (started_) {
      {
        std::lock_guard lock(mutex_);
        state_ = state::stopping;
      }
      changed_.notify_one();
      pthread_join(thread_, nullptr);
    }
  }

  bool submit(const uint8_t* input, size_t size, bool final) {
    std::lock_guard lock(mutex_);
    if (state_ != state::idle) {
      return false;
    }
    request_ = {input, size, final};
    state_ = state::pending;
    changed_.notify_one();
    return true;
  }

  std::unique_ptr<csv_batch> take() {
    std::unique_lock lock(mutex_);
    if (state_ == state::idle) {
      return nullptr;
    }
    changed_.wait(lock, [&] { return state_ == state::ready; });
    state_ = state::idle;
    return std::move(result_);
  }

  void recycle(std::unique_ptr<csv_batch> batch) {
    std::lock_guard lock(mutex_);
    recycled_ = std::move(batch);
  }

private:
  enum class state { idle, pending, ready, stopping };

  struct request {
    const uint8_t* input;
    size_t size;
    bool final;
  };

  csv_batch_pipeline(csv_parser& parser, bool compact_offsets) : parser_(parser), compact_offsets_(compact_offsets) {}

  static void* run(void* context) {
    static_cast<csv_batch_pipeline*>(context)->parse();
    return nullptr;
  }

  void parse() {
    std::unique_lock lock(mutex_);
    for (;;) {
      changed_.wait(lock, [&] { return state_ == state::pending || state_ == state::stopping; });
      if (state_ == state::stopping) {
        return;
      }
      const auto [input, size, final] = request_;
      auto recycled = std::move(recycled_);
      lock.unlock();
      if (recycled) {
        parser_.recycle_batch(std::move(recycled));
      }
      std::unique_ptr<csv_batch> batch(parser_.write_prepared_batch(input, size, final, compact_offsets_));
      lock.lock();
      if (state_ == state::stopping) {
        return;
      }
      result_ = std::move(batch);
      state_ = state::ready;
      changed_.notify_one();
    }
  }

  csv_parser& parser_;
  bool compact_offsets_;
  std::mutex mutex_;
  std::condition_variable changed_;
  pthread_t thread_{};
  request request_{nullptr, 0, false};
  std::unique_ptr<csv_batch> result_;
  std::unique_ptr<csv_batch> recycled_;
  state state_ = state::idle;
  bool started_ = false;
};

csv_batch* write_prepared_batch(void* parser, const uint8_t* data, uint64_t len, bool final, bool compact_offsets) {
  if (parser == nullptr) {
    return nullptr;
  }
  auto* typed = checked_parser(parser);
  if (len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) || (data == nullptr && len != 0)) {
    typed->set_error("prepared parser input is invalid");
    return nullptr;
  }
  return typed->write_prepared_batch(data, static_cast<size_t>(len), final, compact_offsets);
}

csv_split_offsets_batch* checked_split_offsets_batch(void* batch) {
  return static_cast<csv_split_offsets_batch*>(batch);
}

bool valid_column_index(csv_parser& parser, uint32_t column) {
  if (column <= max_column_index) {
    return true;
  }
  parser.set_error("column index exceeds maximum of 2024");
  return false;
}

bool valid_projection(csv_parser& parser, const uint32_t* selected_columns, uint64_t selected_columns_len) {
  if (selected_columns_len > max_projection_length) {
    parser.set_error("selected columns length exceeds maximum of 2024");
    return false;
  }
  if (selected_columns == nullptr) {
    parser.set_error("selected columns are null");
    return false;
  }

  std::array<bool, max_column_index + 1> seen{};
  for (size_t index = 0; index < selected_columns_len; ++index) {
    const uint32_t column = selected_columns[index];
    if (!valid_column_index(parser, column)) {
      return false;
    }
    if (seen[column]) {
      parser.set_error("selected columns must not contain duplicates");
      return false;
    }
    seen[column] = true;
  }
  return true;
}

bool build_row_filters(csv_parser& parser, const uint32_t* descriptors, uint64_t filter_count,
                       const uint8_t* values_data, uint64_t values_data_len, const uint32_t* value_offsets,
                       uint64_t total_value_count, std::vector<row_filter>& filters) {
  if (filter_count > max_filter_program_length) {
    parser.set_error("filter program length exceeds maximum of 4096");
    return false;
  }
  if (filter_count > static_cast<uint64_t>(std::numeric_limits<size_t>::max() / 4)) {
    parser.set_error("filter descriptor length exceeds platform limits");
    return false;
  }
  if (filter_count != 0 && descriptors == nullptr) {
    parser.set_error("filter descriptors are null");
    return false;
  }
  if (values_data_len > std::numeric_limits<uint32_t>::max() ||
      values_data_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    parser.set_error("filter values data length exceeds supported limits");
    return false;
  }
  if (values_data == nullptr && values_data_len != 0) {
    parser.set_error("filter values data is null");
    return false;
  }
  if (total_value_count > std::numeric_limits<uint32_t>::max() ||
      total_value_count > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    parser.set_error("filter value count exceeds supported limits");
    return false;
  }
  if (value_offsets == nullptr) {
    parser.set_error("filter value offsets are null");
    return false;
  }

  uint32_t previous = value_offsets[0];
  if (previous != 0) {
    parser.set_error("filter value offsets must start at zero");
    return false;
  }
  for (size_t index = 0; index < static_cast<size_t>(total_value_count); ++index) {
    const uint32_t next = value_offsets[index + 1];
    if (next < previous || next > values_data_len) {
      parser.set_error("filter value offsets are invalid");
      return false;
    }
    previous = next;
  }
  if (previous != values_data_len) {
    parser.set_error("filter value offsets do not cover the values data");
    return false;
  }

  filters.clear();
  filters.reserve(static_cast<size_t>(filter_count));
  uint64_t leaf_filter_count = 0;
  uint64_t regex_filter_count = 0;
  size_t expression_stack_depth = 0;
  bool has_boolean_operators = false;
  for (size_t index = 0; index < static_cast<size_t>(filter_count); ++index) {
    const size_t descriptor_offset = index * 4;
    const uint32_t raw_kind = descriptors[descriptor_offset];
    const uint32_t column = descriptors[descriptor_offset + 1];
    const uint32_t first_value_index = descriptors[descriptor_offset + 2];
    const uint32_t value_count = descriptors[descriptor_offset + 3];

    if (raw_kind < static_cast<uint32_t>(row_filter_kind::equals) ||
        raw_kind > static_cast<uint32_t>(row_filter_kind::negate)) {
      parser.set_error("filter kind is invalid");
      return false;
    }

    const auto kind = static_cast<row_filter_kind>(raw_kind);
    if (is_boolean_operator(kind)) {
      // Boolean descriptors form a postfix program and store their arity in the column slot.
      has_boolean_operators = true;
      if (first_value_index != 0 || value_count != 0 || column == 0 ||
          (kind == row_filter_kind::negate && column != 1) || column > expression_stack_depth) {
        parser.set_error("filter Boolean operator is invalid");
        return false;
      }
      expression_stack_depth -= static_cast<size_t>(column) - 1;
      filters.push_back(row_filter{
          .enabled = true,
          .kind = kind,
          .column = column,
      });
      continue;
    }

    ++leaf_filter_count;
    if (leaf_filter_count > max_filter_count) {
      parser.set_error("filter count exceeds maximum of 2024");
      return false;
    }
    ++expression_stack_depth;
    if (!valid_column_index(parser, column)) {
      return false;
    }
    if (first_value_index > total_value_count || value_count > total_value_count - first_value_index) {
      parser.set_error("filter descriptor value range is invalid");
      return false;
    }
    if (kind != row_filter_kind::in && kind != row_filter_kind::noin && value_count != 1) {
      parser.set_error("equals, neq, starts-with, and regex filters require exactly one value");
      return false;
    }
    if (kind == row_filter_kind::regex) {
      ++regex_filter_count;
      if (regex_filter_count > max_regex_filter_count) {
        parser.set_error("regex filter count exceeds maximum of 32");
        return false;
      }
      const uint32_t pattern_start = value_offsets[first_value_index];
      const uint32_t pattern_end = value_offsets[first_value_index + 1];
      if (pattern_end - pattern_start > max_regex_pattern_size) {
        parser.set_error("regular expression exceeds 4096 UTF-8 bytes");
        return false;
      }
    }

    row_filter filter{
        .enabled = true,
        .kind = kind,
        .column = column,
    };
    if (kind == row_filter_kind::in || kind == row_filter_kind::noin) {
      filter.values_data = values_data;
      filter.value_offsets = value_offsets + first_value_index;
      filter.value_count = value_count;
    } else {
      const uint32_t start = value_offsets[first_value_index];
      const uint32_t end = value_offsets[first_value_index + 1];
      filter.value = values_data == nullptr ? nullptr : values_data + start;
      filter.value_len = end - start;
    }
    filters.push_back(filter);
  }
  if (has_boolean_operators && expression_stack_depth != 1) {
    parser.set_error("filter Boolean program must produce one result");
    return false;
  }
  return true;
}

} // namespace csv_native

CSV_EXPORT bool csv_parser_add_transform(void* parser, uint32_t column, uint32_t kind) {
  return parser && csv_native::checked_parser(parser)->add_transform(column, kind);
}

CSV_EXPORT bool csv_parser_add_transform_with_default(void* parser, uint32_t column, uint32_t kind,
                                                      const uint8_t* value, uint64_t value_len) {
  if (!parser || (!value && value_len))
    return false;
  using csv_native::transform_kind;
  if (kind != static_cast<uint32_t>(transform_kind::lookup) &&
      kind != static_cast<uint32_t>(transform_kind::date_ymd) &&
      kind != static_cast<uint32_t>(transform_kind::date_dmy) &&
      kind != static_cast<uint32_t>(transform_kind::date_dmy_slash))
    return false;
  const std::string_view fallback(value ? reinterpret_cast<const char*>(value) : "", value_len);
  return csv_native::checked_parser(parser)->add_transform(column, kind, fallback);
}

CSV_EXPORT bool csv_parser_transform_pair(void* parser, uint32_t column, const uint8_t* key, uint64_t key_len,
                                          const uint8_t* value, uint64_t value_len) {
  if (!parser || (!key && key_len) || (!value && value_len))
    return false;
  return csv_native::checked_parser(parser)->add_transform_pair(
      column, {key ? reinterpret_cast<const char*>(key) : "", key_len},
      {value ? reinterpret_cast<const char*>(value) : "", value_len});
}

CSV_EXPORT const char* csv_regex_validate(const uint8_t* pattern, uint64_t pattern_len) {
  static thread_local std::string error;
  error.clear();
  if (pattern_len > csv_native::max_regex_pattern_size ||
      pattern_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    error = "regular expression exceeds 4096 UTF-8 bytes";
    return error.c_str();
  }
  if (pattern == nullptr && pattern_len != 0) {
    error = "regular expression data is null";
    return error.c_str();
  }

  std::string source;
  if (pattern_len != 0) {
    source.assign(reinterpret_cast<const char*>(pattern), static_cast<size_t>(pattern_len));
  }
  csv_native::compile_regex(source, false, error);
  return error.c_str();
}

CSV_EXPORT void* csv_parser_create(int encoding, uint8_t delimiter) {
  if (delimiter == 0 || delimiter == '\n' || delimiter == '\r' || delimiter == '"') {
    return nullptr;
  }
  const auto selected = encoding == 1 ? csv_native::csv_encoding::latin1 : csv_native::csv_encoding::utf8;
  return new csv_native::csv_parser(selected, delimiter);
}

// Internal materialization entry point. Its batches contain Latin1 and must never escape as public UTF-8 batches.
CSV_EXPORT void* csv_parser_create_latin1_rows_with_fixed_columns(uint8_t delimiter, uint32_t fixed_columns) {
  if (delimiter == 0 || delimiter == '\n' || delimiter == '\r' || delimiter == '"') {
    return nullptr;
  }
  return new csv_native::csv_parser(csv_native::csv_encoding::utf8, delimiter, csv_native::batch_layout::latin1,
                                    fixed_columns);
}

CSV_EXPORT void* csv_parser_create_latin1_rows(uint8_t delimiter) {
  return csv_parser_create_latin1_rows_with_fixed_columns(delimiter, 0);
}

CSV_EXPORT void* csv_parser_create_latin1_quoted_rows(uint8_t delimiter, uint32_t fixed_columns) {
  if (delimiter == 0 || delimiter == '\n' || delimiter == '\r' || delimiter == '"') {
    return nullptr;
  }
  return new csv_native::csv_parser(csv_native::csv_encoding::utf8, delimiter,
                                    csv_native::batch_layout::latin1_quoted_spans, fixed_columns);
}

CSV_EXPORT void* csv_parser_create_latin1_rows_with_quoted_spans(uint8_t delimiter) {
  return csv_parser_create_latin1_quoted_rows(delimiter, 0);
}

// Quoted spans retain Latin-1 bytes. The ordinary field parser decodes split and escaped fields as UTF-8.
CSV_EXPORT void* csv_parser_create_latin1_cleanup_rows(uint8_t delimiter, uint32_t fixed_columns) {
  if (delimiter == 0 || delimiter == '\n' || delimiter == '\r' || delimiter == '"') {
    return nullptr;
  }
  return new csv_native::csv_parser(csv_native::csv_encoding::latin1, delimiter,
                                    csv_native::batch_layout::latin1_cleanup, fixed_columns);
}

// Internal materialization path. Ordinary batch callers need packed UTF-8 offsets.
CSV_EXPORT void csv_parser_enable_transformed_quoted_spans(void* parser) {
  if (parser != nullptr) {
    csv_native::checked_parser(parser)->enable_transformed_quoted_spans();
  }
}

CSV_EXPORT void csv_parser_destroy(void* parser) { delete csv_native::checked_parser(parser); }

CSV_EXPORT void csv_parser_set_row_selection(void* parser, uint64_t skip, uint64_t limit, bool capture_header) {
  if (parser != nullptr) {
    csv_native::checked_parser(parser)->set_row_selection(skip, limit, capture_header);
  }
}

CSV_EXPORT void* csv_parser_take_skipped_header(void* parser) {
  return parser == nullptr ? nullptr : csv_native::checked_parser(parser)->take_skipped_header();
}

CSV_EXPORT void csv_parser_set_validation(void* parser, bool strict, bool capture_header, uint64_t max_record_bytes) {
  if (parser != nullptr)
    csv_native::checked_parser(parser)->set_validation(strict, capture_header, max_record_bytes);
}

CSV_EXPORT uint64_t csv_parser_physical_rows(void* parser) {
  return parser == nullptr ? 0 : csv_native::checked_parser(parser)->physical_rows();
}

CSV_EXPORT void csv_parser_set_skip_empty_lines(void* parser) {
  if (parser != nullptr)
    csv_native::checked_parser(parser)->set_skip_empty_lines();
}

CSV_EXPORT uint64_t csv_parser_schema_rows(void* parser) {
  return parser == nullptr ? 0 : csv_native::checked_parser(parser)->schema_rows();
}

CSV_EXPORT uint64_t csv_parser_header_record(void* parser) {
  return parser == nullptr ? 0 : csv_native::checked_parser(parser)->header_record();
}

CSV_EXPORT bool csv_parser_has_pending_record(void* parser) {
  return parser != nullptr && csv_native::checked_parser(parser)->has_pending_record();
}

CSV_EXPORT void* csv_parser_create_dialect(int encoding, uint8_t delimiter, uint32_t fixed_columns, bool quotes,
                                           bool lf_only) {
  if (delimiter == 0 || delimiter == '\n' || delimiter == '\r' || delimiter == '"') {
    return nullptr;
  }
  const auto selected = encoding == 1 ? csv_native::csv_encoding::latin1 : csv_native::csv_encoding::utf8;
  return new csv_native::csv_parser(selected, delimiter, csv_native::batch_layout::utf8, fixed_columns, quotes,
                                    lf_only);
}

CSV_EXPORT void* csv_parser_create_prepared(int encoding, uint8_t delimiter, uint32_t fixed_columns) {
  return csv_parser_create_dialect(encoding, delimiter, fixed_columns, true, false);
}

// The parser owns the projection and predicate buffers after preparation.
CSV_EXPORT bool csv_parser_prepare(void* parser, bool has_projection, const uint32_t* selected_columns,
                                   uint64_t selected_columns_len, const uint32_t* filter_descriptors,
                                   uint64_t filter_count, const uint8_t* values_data, uint64_t values_data_len,
                                   const uint32_t* value_offsets, uint64_t total_value_count) {
  if (parser == nullptr) {
    return false;
  }
  auto* typed = csv_native::checked_parser(parser);
  if (has_projection && !csv_native::valid_projection(*typed, selected_columns, selected_columns_len)) {
    return false;
  }
  std::vector<csv_native::row_filter> filters;
  if (!csv_native::build_row_filters(*typed, filter_descriptors, filter_count, values_data, values_data_len,
                                     value_offsets, total_value_count, filters)) {
    return false;
  }
  return typed->prepare_configuration(has_projection ? selected_columns : nullptr,
                                      has_projection ? static_cast<size_t>(selected_columns_len) : 0,
                                      std::move(filters), values_data, static_cast<size_t>(values_data_len),
                                      value_offsets, static_cast<size_t>(total_value_count));
}

CSV_EXPORT void* csv_parser_write_prepared_batch(void* parser, const uint8_t* data, uint64_t len, bool final) {
  return csv_native::write_prepared_batch(parser, data, len, final, false);
}

// The offset table belongs to the returned batch. A null table selects the wide
// accessor.
CSV_EXPORT void* csv_parser_write_prepared_compact_batch(void* parser, const uint8_t* data, uint64_t len, bool final,
                                                         const uint32_t** offsets) {
  if (offsets == nullptr) {
    return nullptr;
  }
  auto* batch = csv_native::write_prepared_batch(parser, data, len, final, true);
  *offsets = batch == nullptr ? nullptr : batch->field_offsets.narrow_data();
  return batch;
}

// Consumes the batch handle and reports whether the parser retained its buffers.
CSV_EXPORT bool csv_parser_recycle_batch(void* parser, void* batch) {
  std::unique_ptr<csv_native::csv_batch> owned(csv_native::checked_batch(batch));
  return parser != nullptr && owned && csv_native::checked_parser(parser)->recycle_batch(std::move(owned));
}

CSV_EXPORT void* csv_parser_batch_pipeline_start(void* parser, bool compact_offsets) {
  return parser == nullptr
             ? nullptr
             : csv_native::csv_batch_pipeline::start(*csv_native::checked_parser(parser), compact_offsets).release();
}

// The caller keeps the input alive and unchanged until take or destroy.
CSV_EXPORT bool csv_parser_batch_pipeline_submit(void* pipeline, const uint8_t* data, uint64_t len, bool final) {
  if (pipeline == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) ||
      (data == nullptr && len != 0)) {
    return false;
  }
  return static_cast<csv_native::csv_batch_pipeline*>(pipeline)->submit(data, static_cast<size_t>(len), final);
}

CSV_EXPORT void* csv_parser_batch_pipeline_take(void* pipeline, const uint32_t** offsets) {
  auto batch = pipeline == nullptr ? nullptr : static_cast<csv_native::csv_batch_pipeline*>(pipeline)->take();
  if (offsets != nullptr) {
    *offsets = batch ? batch->field_offsets.narrow_data() : nullptr;
  }
  return batch.release();
}

CSV_EXPORT void csv_parser_batch_pipeline_recycle(void* pipeline, void* batch) {
  std::unique_ptr<csv_native::csv_batch> owned(csv_native::checked_batch(batch));
  if (pipeline != nullptr) {
    static_cast<csv_native::csv_batch_pipeline*>(pipeline)->recycle(std::move(owned));
  }
}

CSV_EXPORT void csv_parser_batch_pipeline_destroy(void* pipeline) {
  delete static_cast<csv_native::csv_batch_pipeline*>(pipeline);
}

CSV_EXPORT void* csv_parser_write_raw_records(void* parser, const uint8_t* data, uint64_t len, bool final) {
  if (parser == nullptr) {
    return nullptr;
  }
  auto* typed = csv_native::checked_parser(parser);
  if (len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) || (data == nullptr && len != 0)) {
    typed->set_error("raw record input is invalid");
    return nullptr;
  }
  return typed->write_raw_records(data, static_cast<size_t>(len), final);
}

CSV_EXPORT uint64_t csv_parser_write_prepared_count(void* parser, const uint8_t* data, uint64_t len, bool final) {
  if (parser == nullptr) {
    return csv_native::prepared_count_error;
  }
  auto* typed = csv_native::checked_parser(parser);
  if (len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) || (data == nullptr && len != 0)) {
    typed->set_error("prepared parser input is invalid");
    return csv_native::prepared_count_error;
  }
  return typed->write_prepared_count(data, static_cast<size_t>(len), final);
}

CSV_EXPORT void csv_parser_reset(void* parser) {
  if (parser == nullptr) {
    return;
  }
  csv_native::checked_parser(parser)->reset();
}

CSV_EXPORT void csv_parser_reset_stream(void* parser) {
  if (parser != nullptr) {
    csv_native::checked_parser(parser)->reset_stream();
  }
}

CSV_EXPORT void* csv_parser_write_batch(void* parser, const uint8_t* data, uint64_t len, bool final) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }

  return csv_native::checked_parser(parser)->write_batch(data, static_cast<size_t>(len), final);
}

CSV_EXPORT void* csv_parser_write_strict_batch(void* parser, const uint8_t* data, uint64_t len, bool final) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }

  return csv_native::checked_parser(parser)->write_strict_batch(data, static_cast<size_t>(len), final);
}

CSV_EXPORT void* csv_parser_finish_batch(void* parser) {
  if (parser == nullptr) {
    return nullptr;
  }

  return csv_native::checked_parser(parser)->finish_batch();
}

CSV_EXPORT void* csv_parser_finish_strict_batch(void* parser) {
  if (parser == nullptr) {
    return nullptr;
  }

  return csv_native::checked_parser(parser)->finish_strict_batch();
}

CSV_EXPORT void* csv_parser_write_fixed_batch(void* parser, const uint8_t* data, uint64_t len, bool final,
                                              uint32_t fixed_columns) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }

  return csv_native::checked_parser(parser)->write_fixed_batch(data, static_cast<size_t>(len), final, fixed_columns);
}

CSV_EXPORT void* csv_parser_finish_fixed_batch(void* parser, uint32_t fixed_columns) {
  if (parser == nullptr) {
    return nullptr;
  }

  return csv_native::checked_parser(parser)->finish_fixed_batch(fixed_columns);
}

CSV_EXPORT void* csv_parser_write_projected_batch(void* parser, const uint8_t* data, uint64_t len, bool final,
                                                  bool has_projection, const uint32_t* selected_columns,
                                                  uint64_t selected_columns_len, bool has_filter,
                                                  uint32_t filter_column, const uint8_t* filter_value,
                                                  uint64_t filter_value_len) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) ||
      filter_value_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) ||
      (filter_value == nullptr && filter_value_len != 0)) {
    return nullptr;
  }

  auto* typed = csv_native::checked_parser(parser);
  if ((has_projection && !csv_native::valid_projection(*typed, selected_columns, selected_columns_len)) ||
      (has_filter && !csv_native::valid_column_index(*typed, filter_column))) {
    return nullptr;
  }

  return typed->write_projected_batch(
      data, static_cast<size_t>(len), final, has_projection ? selected_columns : nullptr,
      has_projection ? static_cast<size_t>(selected_columns_len) : 0,
      csv_native::row_filter{
          .enabled = has_filter,
          .kind = has_filter ? csv_native::row_filter_kind::equals : csv_native::row_filter_kind::none,
          .column = filter_column,
          .value = filter_value,
          .value_len = static_cast<size_t>(filter_value_len),
      });
}

CSV_EXPORT void* csv_parser_write_projected_batch_where_all(void* parser, const uint8_t* data, uint64_t len, bool final,
                                                            bool has_projection, const uint32_t* selected_columns,
                                                            uint64_t selected_columns_len,
                                                            const uint32_t* filter_descriptors, uint64_t filter_count,
                                                            const uint8_t* values_data, uint64_t values_data_len,
                                                            const uint32_t* value_offsets, uint64_t total_value_count) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }

  auto* typed = csv_native::checked_parser(parser);
  if (has_projection && !csv_native::valid_projection(*typed, selected_columns, selected_columns_len)) {
    return nullptr;
  }

  std::vector<csv_native::row_filter> filters;
  if (!csv_native::build_row_filters(*typed, filter_descriptors, filter_count, values_data, values_data_len,
                                     value_offsets, total_value_count, filters)) {
    return nullptr;
  }

  return typed->write_projected_batch_where_all(
      data, static_cast<size_t>(len), final, has_projection ? selected_columns : nullptr,
      has_projection ? static_cast<size_t>(selected_columns_len) : 0, filters.data(), filters.size());
}

CSV_EXPORT void csv_batch_destroy(void* batch) { delete static_cast<csv_native::csv_batch*>(batch); }

CSV_EXPORT uint64_t csv_batch_row_count(void* batch) {
  if (batch == nullptr) {
    return 0;
  }
  const auto* typed = static_cast<const csv_native::csv_batch*>(batch);
  return typed->row_offsets.empty() ? 0 : typed->row_offsets.size() - 1;
}

CSV_EXPORT uint64_t csv_batch_total_fields(void* batch) {
  if (batch == nullptr) {
    return 0;
  }
  const auto* typed = static_cast<const csv_native::csv_batch*>(batch);
  return typed->field_offsets.size() - 1;
}

CSV_EXPORT uint64_t csv_batch_data_len(void* batch) {
  if (batch == nullptr) {
    return 0;
  }
  return static_cast<const csv_native::csv_batch*>(batch)->data.size();
}

CSV_EXPORT const uint8_t* csv_batch_data_ptr(void* batch) {
  if (batch == nullptr) {
    return nullptr;
  }
  const auto* typed = static_cast<const csv_native::csv_batch*>(batch);
  return reinterpret_cast<const uint8_t*>(typed->data.data());
}

CSV_EXPORT const uint64_t* csv_batch_row_offsets_ptr(void* batch) {
  if (batch == nullptr) {
    return nullptr;
  }
  return static_cast<const csv_native::csv_batch*>(batch)->row_offsets.data();
}

CSV_EXPORT const uint64_t* csv_batch_field_offsets_ptr(void* batch) {
  if (batch == nullptr) {
    return nullptr;
  }
  return static_cast<const csv_native::csv_batch*>(batch)->field_offsets.wide_data();
}

// Null for an all-decoded batch. Otherwise there is one 0/1 flag per output row.
CSV_EXPORT const uint8_t* csv_batch_quoted_rows_ptr(void* batch) {
  const auto* typed = csv_native::checked_batch(batch);
  return typed == nullptr || typed->quoted_rows.empty() ? nullptr : typed->quoted_rows.data();
}

CSV_EXPORT uint64_t csv_batch_count_where_equals(void* batch, uint32_t column, const uint8_t* value,
                                                 uint64_t value_len) {
  if (batch == nullptr || (value == nullptr && value_len != 0) ||
      value_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return 0;
  }
  if (column > csv_native::max_column_index) {
    return 0;
  }

  const auto* typed = csv_native::checked_batch(batch);
  const auto needle_len = static_cast<size_t>(value_len);
  uint64_t count = 0;

  for (size_t row = 0; row + 1 < typed->row_offsets.size(); ++row) {
    const size_t row_begin = typed->row_offsets[row];
    const size_t row_end = typed->row_offsets[row + 1];
    const size_t field_index = row_begin + column;
    if (field_index >= row_end) {
      continue;
    }

    const size_t start = typed->field_offsets[field_index];
    const size_t end = typed->field_offsets[field_index + 1];
    const size_t len = end - start;
    if (len == needle_len && (len == 0 || std::memcmp(typed->data.data() + start, value, len) == 0)) {
      ++count;
    }
  }

  return count;
}

CSV_EXPORT uint64_t csv_parser_write_count(void* parser, const uint8_t* data, uint64_t len, bool final) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return 0;
  }

  return csv_native::checked_parser(parser)->write_count(data, static_cast<size_t>(len), final);
}

CSV_EXPORT uint64_t csv_parser_count_trusted_newlines(const uint8_t* data, uint64_t len) {
  if (len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return 0;
  }

  return csv_native::count_trusted_newlines(data, static_cast<size_t>(len));
}

CSV_EXPORT void* csv_parser_find_split_offsets_v2(const char* path, uint64_t shard_count, uint8_t delimiter,
                                                  bool strip_utf8_bom) {
  if (shard_count > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return nullptr;
  }
  return csv_native::find_csv_safe_split_offsets(path, static_cast<size_t>(shard_count), delimiter, strip_utf8_bom)
      .release();
}

CSV_EXPORT void* csv_parser_find_split_offsets(const char* path, uint64_t shard_count, uint8_t delimiter) {
  return csv_parser_find_split_offsets_v2(path, shard_count, delimiter, true);
}

CSV_EXPORT void csv_split_offsets_batch_destroy(void* batch) { delete csv_native::checked_split_offsets_batch(batch); }

CSV_EXPORT uint64_t csv_split_offsets_batch_count(void* batch) {
  if (batch == nullptr) {
    return 0;
  }
  return csv_native::checked_split_offsets_batch(batch)->offsets.size();
}

CSV_EXPORT const uint64_t* csv_split_offsets_batch_ptr(void* batch) {
  if (batch == nullptr) {
    return nullptr;
  }
  return csv_native::checked_split_offsets_batch(batch)->offsets.data();
}

CSV_EXPORT uint64_t csv_parser_finish_count(void* parser) {
  if (parser == nullptr) {
    return 0;
  }

  return csv_native::checked_parser(parser)->finish_count();
}

CSV_EXPORT uint64_t csv_parser_write_count_where_all(void* parser, const uint8_t* data, uint64_t len, bool final,
                                                     const uint32_t* filter_descriptors, uint64_t filter_count,
                                                     const uint8_t* values_data, uint64_t values_data_len,
                                                     const uint32_t* value_offsets, uint64_t total_value_count) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) {
    return 0;
  }

  auto* typed = csv_native::checked_parser(parser);
  std::vector<csv_native::row_filter> filters;
  if (!csv_native::build_row_filters(*typed, filter_descriptors, filter_count, values_data, values_data_len,
                                     value_offsets, total_value_count, filters)) {
    return 0;
  }

  return typed->write_count_where_all(data, static_cast<size_t>(len), final, filters.data(), filters.size());
}

CSV_EXPORT uint64_t csv_parser_finish_count_where_all(void* parser, const uint32_t* filter_descriptors,
                                                      uint64_t filter_count, const uint8_t* values_data,
                                                      uint64_t values_data_len, const uint32_t* value_offsets,
                                                      uint64_t total_value_count) {
  if (parser == nullptr) {
    return 0;
  }

  auto* typed = csv_native::checked_parser(parser);
  std::vector<csv_native::row_filter> filters;
  if (!csv_native::build_row_filters(*typed, filter_descriptors, filter_count, values_data, values_data_len,
                                     value_offsets, total_value_count, filters)) {
    return 0;
  }

  return typed->finish_count_where_all(filters.data(), filters.size());
}

CSV_EXPORT uint64_t csv_parser_write_count_where_equals(void* parser, const uint8_t* data, uint64_t len, bool final,
                                                        uint32_t filter_column, const uint8_t* filter_value,
                                                        uint64_t filter_value_len) {
  if (parser == nullptr || len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) ||
      filter_value_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max()) ||
      (filter_value == nullptr && filter_value_len != 0)) {
    return 0;
  }

  auto* typed = csv_native::checked_parser(parser);
  if (!csv_native::valid_column_index(*typed, filter_column)) {
    return 0;
  }

  return typed->write_count_where_equals(data, static_cast<size_t>(len), final,
                                         csv_native::row_filter{
                                             .enabled = true,
                                             .kind = csv_native::row_filter_kind::equals,
                                             .column = filter_column,
                                             .value = filter_value,
                                             .value_len = static_cast<size_t>(filter_value_len),
                                         });
}

CSV_EXPORT const char* csv_parser_last_error(void* parser) {
  if (parser == nullptr) {
    return "parser is null";
  }
  return csv_native::checked_parser(parser)->last_error();
}
