#include "csv_field_offsets.hpp"
#include <catch2/catch_test_macros.hpp>
#include <catch2/generators/catch_generators.hpp>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <limits>
#include <memory>
#include <string>
#include <string_view>
#include <type_traits>
#include <vector>

extern "C" {
int csv_runtime_supports_avx2();
void* csv_parser_create(int encoding, uint8_t delimiter);
void* csv_parser_create_latin1_rows(uint8_t delimiter);
void* csv_parser_create_latin1_rows_with_quoted_spans(uint8_t delimiter);
void* csv_parser_create_latin1_quoted_rows(uint8_t delimiter, uint32_t fixed_columns);
void* csv_parser_create_latin1_cleanup_rows(uint8_t delimiter, uint32_t fixed_columns);
void* csv_parser_create_latin1_rows_with_fixed_columns(uint8_t delimiter, uint32_t fixed_columns);
void csv_parser_destroy(void* parser);
void csv_parser_reset(void* parser);
void csv_parser_reset_stream(void* parser);
bool csv_parser_add_transform(void* parser, uint32_t column, uint32_t kind);
bool csv_parser_transform_pair(void* parser, uint32_t column, const uint8_t* key, uint64_t key_len,
                               const uint8_t* value, uint64_t value_len);
void csv_parser_enable_transformed_quoted_spans(void* parser);
bool csv_parser_prepare(void* parser, bool has_projection, const uint32_t* selected_columns,
                        uint64_t selected_columns_len, const uint32_t* filter_descriptors, uint64_t filter_count,
                        const uint8_t* values_data, uint64_t values_data_len, const uint32_t* value_offsets,
                        uint64_t total_value_count);
void* csv_parser_write_prepared_batch(void* parser, const uint8_t* data, uint64_t len, bool final);
void csv_parser_set_validation(void* parser, bool strict, bool capture_header, uint64_t max_record_bytes);
void* csv_parser_write_prepared_compact_batch(void* parser, const uint8_t* data, uint64_t len, bool final,
                                              const uint32_t** offsets);
bool csv_parser_recycle_batch(void* parser, void* batch);
void* csv_parser_batch_pipeline_start(void* parser, bool compact_offsets);
bool csv_parser_batch_pipeline_submit(void* pipeline, const uint8_t* data, uint64_t len, bool final);
void* csv_parser_batch_pipeline_take(void* pipeline, const uint32_t** offsets);
void csv_parser_batch_pipeline_recycle(void* pipeline, void* batch);
void csv_parser_batch_pipeline_destroy(void* pipeline);
uint64_t csv_parser_write_prepared_count(void* parser, const uint8_t* data, uint64_t len, bool final);
void* csv_parser_write_batch(void* parser, const uint8_t* data, uint64_t len, bool final);
void* csv_parser_finish_batch(void* parser);
void* csv_parser_write_strict_batch(void* parser, const uint8_t* data, uint64_t len, bool final);
void* csv_parser_finish_strict_batch(void* parser);
void* csv_parser_write_fixed_batch(void* parser, const uint8_t* data, uint64_t len, bool final, uint32_t fixed_columns);
void* csv_parser_finish_fixed_batch(void* parser, uint32_t fixed_columns);
void* csv_parser_write_projected_batch(void* parser, const uint8_t* data, uint64_t len, bool final, bool has_projection,
                                       const uint32_t* selected_columns, uint64_t selected_columns_len, bool has_filter,
                                       uint32_t filter_column, const uint8_t* filter_value, uint64_t filter_value_len);
void* csv_parser_write_projected_batch_where_all(void* parser, const uint8_t* data, uint64_t len, bool final,
                                                 bool has_projection, const uint32_t* selected_columns,
                                                 uint64_t selected_columns_len, const uint32_t* filter_descriptors,
                                                 uint64_t filter_count, const uint8_t* values_data,
                                                 uint64_t values_data_len, const uint32_t* value_offsets,
                                                 uint64_t total_value_count);
void* csv_parser_find_split_offsets(const char* path, uint64_t shard_count, uint8_t delimiter);
uint64_t csv_parser_write_count(void* parser, const uint8_t* data, uint64_t len, bool final);
uint64_t csv_parser_finish_count(void* parser);
uint64_t csv_parser_write_count_where_all(void* parser, const uint8_t* data, uint64_t len, bool final,
                                          const uint32_t* filter_descriptors, uint64_t filter_count,
                                          const uint8_t* values_data, uint64_t values_data_len,
                                          const uint32_t* value_offsets, uint64_t total_value_count);
uint64_t csv_parser_finish_count_where_all(void* parser, const uint32_t* filter_descriptors, uint64_t filter_count,
                                           const uint8_t* values_data, uint64_t values_data_len,
                                           const uint32_t* value_offsets, uint64_t total_value_count);
const char* csv_regex_validate(const uint8_t* pattern, uint64_t pattern_len);
uint64_t csv_parser_write_count_where_equals(void* parser, const uint8_t* data, uint64_t len, bool final,
                                             uint32_t filter_column, const uint8_t* filter_value,
                                             uint64_t filter_value_len);
const char* csv_parser_last_error(void* parser);
void csv_batch_destroy(void* batch);
void csv_split_offsets_batch_destroy(void* batch);
uint64_t csv_batch_row_count(void* batch);
uint64_t csv_batch_total_fields(void* batch);
uint64_t csv_batch_data_len(void* batch);
const uint8_t* csv_batch_data_ptr(void* batch);
const uint8_t* csv_batch_quoted_rows_ptr(void* batch);
const uint64_t* csv_batch_row_offsets_ptr(void* batch);
const uint64_t* csv_batch_field_offsets_ptr(void* batch);
uint64_t csv_split_offsets_batch_count(void* batch);
const uint64_t* csv_split_offsets_batch_ptr(void* batch);
}

static_assert(std::is_same_v<decltype(csv_batch_row_offsets_ptr(nullptr)), const uint64_t*>);
static_assert(std::is_same_v<decltype(csv_batch_field_offsets_ptr(nullptr)), const uint64_t*>);

namespace {

uint32_t next_random(uint32_t& state) {
  state ^= state << 13;
  state ^= state >> 17;
  state ^= state << 5;
  return state;
}

void write_count_chunk(void* parser, std::string_view chunk, uint64_t& rows) {
  rows += csv_parser_write_count(parser, reinterpret_cast<const uint8_t*>(chunk.data()), chunk.size(), false);
}

uint64_t count_rows_in_chunks(std::string_view input, size_t chunk_size) {
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);

  uint64_t rows = 0;
  for (size_t offset = 0; offset < input.size(); offset += chunk_size) {
    write_count_chunk(parser, input.substr(offset, std::min(chunk_size, input.size() - offset)), rows);
  }
  rows += csv_parser_finish_count(parser);
  csv_parser_destroy(parser);
  return rows;
}

std::string decode_latin1_reference(const uint8_t* data, size_t len) {
  std::string decoded;
  decoded.reserve(len * 2);
  for (size_t index = 0; index < len; ++index) {
    const uint8_t byte = data[index];
    if (byte < 0x80) {
      decoded.push_back(static_cast<char>(byte));
    } else {
      decoded.push_back(static_cast<char>(0xC0 | (byte >> 6)));
      decoded.push_back(static_cast<char>(0x80 | (byte & 0x3F)));
    }
  }
  return decoded;
}

std::string make_fuzz_bytes(uint32_t seed) {
  static constexpr uint8_t alphabet[] = {
      'a', 'b', 'c', '0', '1', ',', ';', '"', '\n', '\r', ' ', 0x80, 0xE1,
  };
  uint32_t state = seed;
  const size_t len = 1 + (next_random(state) % 256);
  std::string bytes;
  bytes.reserve(len);
  for (size_t i = 0; i < len; ++i) {
    bytes.push_back(static_cast<char>(alphabet[next_random(state) % std::size(alphabet)]));
  }
  return bytes;
}

void destroy_batch_if_present(void* batch) {
  if (batch != nullptr) {
    csv_batch_destroy(batch);
  }
}

void* write_batch_mode(void* parser, bool strict, const uint8_t* data, size_t len, bool final) {
  return strict ? csv_parser_write_strict_batch(parser, data, len, final)
                : csv_parser_write_batch(parser, data, len, final);
}

void require_two_field_batch(void* batch, std::string_view first, std::string_view second) {
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 1);
  REQUIRE(csv_batch_total_fields(batch) == 2);

  std::string expected(first);
  expected.append(second);
  REQUIRE(csv_batch_data_len(batch) == expected.size());
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), expected.size()) == expected);

  const uint64_t* row_offsets = csv_batch_row_offsets_ptr(batch);
  const uint64_t* field_offsets = csv_batch_field_offsets_ptr(batch);
  REQUIRE(row_offsets != nullptr);
  REQUIRE(field_offsets != nullptr);
  REQUIRE(row_offsets[0] == 0);
  REQUIRE(row_offsets[1] == 2);
  REQUIRE(field_offsets[0] == 0);
  REQUIRE(field_offsets[1] == first.size());
  REQUIRE(field_offsets[2] == expected.size());
}

void append_batch_rows(void* batch, std::vector<std::vector<std::string>>& rows,
                       std::vector<uint8_t>* quoted_flags = nullptr) {
  REQUIRE(batch != nullptr);
  const uint64_t* row_offsets = csv_batch_row_offsets_ptr(batch);
  const uint64_t* field_offsets = csv_batch_field_offsets_ptr(batch);
  const uint8_t* data = csv_batch_data_ptr(batch);
  const uint8_t* flags = csv_batch_quoted_rows_ptr(batch);
  if (quoted_flags == nullptr) {
    REQUIRE(flags == nullptr);
  }
  REQUIRE(row_offsets[0] == 0);
  REQUIRE(field_offsets[0] == 0);
  for (uint64_t row = 0; row < csv_batch_row_count(batch); ++row) {
    const uint8_t quoted = flags == nullptr ? 0 : flags[row];
    if (quoted_flags != nullptr) {
      REQUIRE(quoted <= 1);
      quoted_flags->push_back(quoted);
    }
    auto& fields = rows.emplace_back();
    REQUIRE(row_offsets[row] <= row_offsets[row + 1]);
    REQUIRE(row_offsets[row + 1] <= csv_batch_total_fields(batch));
    for (uint64_t field = row_offsets[row]; field < row_offsets[row + 1]; ++field) {
      const uint64_t start = field_offsets[field];
      const uint64_t end = field_offsets[field + 1];
      REQUIRE(start <= end);
      REQUIRE(end <= csv_batch_data_len(batch));
      if (quoted) {
        REQUIRE(end - start >= 3);
        REQUIRE(data[start] == '"');
        REQUIRE(data[end - 2] == '"');
        REQUIRE(data[end - 1] == (field + 1 == row_offsets[row + 1] ? '\n' : ';'));
      }
      fields.emplace_back(reinterpret_cast<const char*>(data + start + quoted), end - start - 3 * quoted);
    }
  }
  REQUIRE(row_offsets[csv_batch_row_count(batch)] == csv_batch_total_fields(batch));
  REQUIRE(field_offsets[csv_batch_total_fields(batch)] == csv_batch_data_len(batch));
  csv_batch_destroy(batch);
}

void fuzz_batch_mode(std::string_view input, bool strict) {
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);

  const size_t split = input.size() / 2;
  void* first =
      strict ? csv_parser_write_strict_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), split, false)
             : csv_parser_write_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), split, false);
  destroy_batch_if_present(first);
  if (first == nullptr && strict) {
    csv_parser_destroy(parser);
    return;
  }

  void* second = strict ? csv_parser_write_strict_batch(parser, reinterpret_cast<const uint8_t*>(input.data() + split),
                                                        input.size() - split, false)
                        : csv_parser_write_batch(parser, reinterpret_cast<const uint8_t*>(input.data() + split),
                                                 input.size() - split, false);
  destroy_batch_if_present(second);
  if (second == nullptr && strict) {
    csv_parser_destroy(parser);
    return;
  }

  void* end = strict ? csv_parser_finish_strict_batch(parser) : csv_parser_finish_batch(parser);
  destroy_batch_if_present(end);
  csv_parser_destroy(parser);
}

void fuzz_fixed_mode(std::string_view input) {
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch =
      csv_parser_write_fixed_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, 3);
  destroy_batch_if_present(batch);
  csv_parser_destroy(parser);
}

void fuzz_count_mode(std::string_view input) {
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  const size_t split = input.size() / 3;
  uint64_t rows = csv_parser_write_count(parser, reinterpret_cast<const uint8_t*>(input.data()), split, false);
  rows += csv_parser_write_count(parser, reinterpret_cast<const uint8_t*>(input.data() + split), input.size() - split,
                                 false);
  rows += csv_parser_finish_count(parser);
  csv_parser_destroy(parser);

  parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true);
  csv_parser_destroy(parser);
  REQUIRE(batch != nullptr);
  REQUIRE(rows == csv_batch_row_count(batch));
  csv_batch_destroy(batch);
}

} // namespace

TEST_CASE("native C ABI reports AVX2 support") {
#if defined(__x86_64__)
  REQUIRE(csv_runtime_supports_avx2() == 1);
#else
  REQUIRE(csv_runtime_supports_avx2() == 0);
#endif
}

TEST_CASE("native C ABI counts chunked quoted rows") {
  void* parser = csv_parser_create(0, ';');
  REQUIRE(parser != nullptr);

  uint64_t rows = 0;
  write_count_chunk(parser, "\"id\";\"uf\"\n\"1\";\"SP\"\n\"2\";\"", rows);
  write_count_chunk(parser, "RJ\"\n\"3\";\"S\nP\"", rows);
  rows += csv_parser_finish_count(parser);

  csv_parser_destroy(parser);

  REQUIRE(rows == 4);
}

TEST_CASE("native C ABI count preserves plain row state across SIMD and chunk boundaries") {
  std::string input(15, 'a');
  input += "\n\n";
  input.append(14, 'b');
  input += '\n';
  input.append(31, 'c');
  input += "\n\n";
  input.append(32, 'd');
  input += ",tail";

  for (const size_t chunk_size : {input.size(), size_t{15}, size_t{16}, size_t{17}, size_t{31}, size_t{32}, size_t{33},
                                  size_t{63}, size_t{64}, size_t{65}}) {
    REQUIRE(count_rows_in_chunks(input, chunk_size) == 6);
  }
}

TEST_CASE("native C ABI count falls back for quote and CR state carried across chunks") {
  SECTION("pending closing quote") {
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);

    uint64_t rows = 0;
    write_count_chunk(parser, "\"quoted\nvalue\"", rows);
    write_count_chunk(parser, "\nplain\n\nnext", rows);
    rows += csv_parser_finish_count(parser);
    csv_parser_destroy(parser);

    REQUIRE(rows == 4);
  }

  SECTION("CRLF pair") {
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);

    uint64_t rows = 0;
    write_count_chunk(parser, "first\r", rows);
    write_count_chunk(parser, "\nsecond\n\nthird", rows);
    rows += csv_parser_finish_count(parser);
    csv_parser_destroy(parser);

    REQUIRE(rows == 4);
  }

  SECTION("escaped and unquoted quotes") {
    const std::string input = "unquoted\"quote\n\"escaped \"\" quote\ninside\",tail\nlast";
    for (const size_t chunk_size :
         {size_t{1}, size_t{15}, size_t{16}, size_t{17}, size_t{31}, size_t{32}, size_t{33}}) {
      REQUIRE(count_rows_in_chunks(input, chunk_size) == 3);
    }
  }
}

TEST_CASE("native C ABI finds csv-safe split offsets") {
  const auto path =
      std::filesystem::path(__FILE__).parent_path().parent_path() / "corpus/native/safe-split-multiline.csv";
  std::ifstream file(path, std::ios::binary);
  REQUIRE(file.is_open());
  const std::string bytes{std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
  REQUIRE(!file.bad());

  void* batch = csv_parser_find_split_offsets(path.c_str(), 3, ';');
  REQUIRE(batch != nullptr);

  const uint64_t count = csv_split_offsets_batch_count(batch);
  REQUIRE(count >= 2);
  const uint64_t* offsets = csv_split_offsets_batch_ptr(batch);
  REQUIRE(offsets != nullptr);
  REQUIRE(offsets[0] == 0);

  for (uint64_t index = 1; index < count; ++index) {
    REQUIRE(offsets[index] >= offsets[index - 1]);
    if (offsets[index] == static_cast<uint64_t>(bytes.size())) {
      continue;
    }
    REQUIRE(offsets[index] < bytes.size());
    REQUIRE(bytes[static_cast<size_t>(offsets[index] - 1)] == '\n');
  }

  REQUIRE(offsets[count - 1] == bytes.size());
  csv_split_offsets_batch_destroy(batch);
}

TEST_CASE("native C ABI decodes latin1 batches to utf8") {
  const uint8_t input[] = {
      'n', 'a', 'm', 'e', '\n', 'J', 'o', 0xE3, 'o', '\n',
  };

  void* parser = csv_parser_create(1, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_batch(parser, input, sizeof(input), true);
  csv_parser_destroy(parser);

  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 2);
  REQUIRE(csv_batch_total_fields(batch) == 2);

  const auto* data = reinterpret_cast<const char*>(csv_batch_data_ptr(batch));
  const auto len = static_cast<size_t>(csv_batch_data_len(batch));
  REQUIRE(std::string(data, len).find("Jo\xC3\xA3o") != std::string::npos);

  csv_batch_destroy(batch);
}

TEST_CASE("plain native batches keep quoted payload bytes and offsets across chunk boundaries") {
  const std::string binary{"\0\xe9\xff", 3};
  const std::string input = "\"a\";\"\";\"b\"\n"
                            "\"x;y\";\"" +
                            binary +
                            "\";\"c\nd\"\n"
                            "plain;\"e\"\"f\";g\r\n"
                            "\"last\";\"\";\"row\"\n";
  const auto* data = reinterpret_cast<const uint8_t*>(input.data());
  for (int encoding : {0, 1}) {
    const auto payload = encoding == 0
                             ? binary
                             : decode_latin1_reference(reinterpret_cast<const uint8_t*>(binary.data()), binary.size());
    const std::vector<std::vector<std::string>> expected = {
        {"a", "", "b"}, {"x;y", payload, "c\nd"}, {"plain", "e\"f", "g"}, {"last", "", "row"}};
    for (bool fixed : {false, true}) {
      for (size_t split = 0; split <= input.size(); ++split) {
        CAPTURE(encoding, fixed, split);
        void* parser = csv_parser_create(encoding, ';');
        REQUIRE(parser != nullptr);
        const auto write = [&](const uint8_t* chunk, size_t len, bool final) {
          return fixed ? csv_parser_write_fixed_batch(parser, chunk, len, final, 3)
                       : csv_parser_write_batch(parser, chunk, len, final);
        };
        std::vector<std::vector<std::string>> rows;
        append_batch_rows(write(data, split, false), rows);
        append_batch_rows(write(data + split, input.size() - split, true), rows);
        csv_parser_destroy(parser);
        REQUIRE(rows == expected);
      }
    }
  }
}

TEST_CASE("native batches preserve quoted fields across short copy sizes") {
  constexpr std::string_view sample = "0123456789abcdefg";
  std::vector<std::vector<std::string>> expected(1);
  std::string input;
  for (size_t size = 0; size <= sample.size(); ++size) {
    expected.front().emplace_back(sample.substr(0, size));
    input += '"';
    input += sample.substr(0, size);
    input += '"';
    input += size == sample.size() ? '\n' : ';';
  }

  const std::string padded = "\" \t " + input.substr(1);
  for (bool trim : {false, true}) {
    CAPTURE(trim);
    void* parser = csv_parser_create(0, ';');
    REQUIRE(parser != nullptr);
    if (trim) {
      constexpr uint32_t offsets[] = {0};
      REQUIRE(csv_parser_add_transform(parser, 0, 0)); // trim
      REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, offsets, 0));
    }
    const auto& record = trim ? padded : input;
    const auto* data = reinterpret_cast<const uint8_t*>(record.data());
    auto* batch = trim ? csv_parser_write_prepared_batch(parser, data, record.size(), true)
                       : csv_parser_write_batch(parser, data, record.size(), true);
    csv_parser_destroy(parser);
    std::vector<std::vector<std::string>> rows;
    append_batch_rows(batch, rows);
    REQUIRE(rows == expected);
  }
}

TEST_CASE("native C ABI decodes full latin1 high range to utf8") {
  std::vector<uint8_t> input;
  std::string expected;
  for (uint16_t value = 0x80; value <= 0xFF; ++value) {
    const auto byte = static_cast<uint8_t>(value);
    input.push_back(byte);
    expected.push_back(static_cast<char>(0xC0 | (byte >> 6)));
    expected.push_back(static_cast<char>(0x80 | (byte & 0x3F)));
  }
  input.push_back('\n');

  void* parser = csv_parser_create(1, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_batch(parser, input.data(), input.size(), true);
  csv_parser_destroy(parser);

  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 1);
  REQUIRE(csv_batch_total_fields(batch) == 1);

  const auto* data = reinterpret_cast<const char*>(csv_batch_data_ptr(batch));
  const auto len = static_cast<size_t>(csv_batch_data_len(batch));
  REQUIRE(std::string(data, len) == expected);

  csv_batch_destroy(batch);
}

TEST_CASE("native C ABI decodes latin1 SIMD tails and mixed runs") {
  for (const size_t len : {15, 16, 17, 31, 32, 33, 63, 64, 65}) {
    std::vector<uint8_t> input(len, 0xE1);
    const std::string expected = decode_latin1_reference(input.data(), input.size());
    input.push_back('\n');

    void* parser = csv_parser_create(1, ',');
    REQUIRE(parser != nullptr);
    void* batch = csv_parser_write_batch(parser, input.data(), input.size(), true);
    csv_parser_destroy(parser);

    REQUIRE(batch != nullptr);
    REQUIRE(csv_batch_row_count(batch) == 1);
    const auto* data = reinterpret_cast<const char*>(csv_batch_data_ptr(batch));
    const auto data_len = static_cast<size_t>(csv_batch_data_len(batch));
    REQUIRE(std::string(data, data_len) == expected);
    csv_batch_destroy(batch);
  }

  std::vector<uint8_t> mixed;
  mixed.insert(mixed.end(), 15, 'A');
  mixed.insert(mixed.end(), 16, 0x80);
  mixed.push_back('B');
  mixed.insert(mixed.end(), 17, 0xFF);
  mixed.insert(mixed.end(), 31, 'C');
  mixed.push_back(0x81);
  for (uint8_t index = 0; index < 64; ++index) {
    mixed.push_back(index % 2 == 0 ? 0 : static_cast<uint8_t>(0x80 + index));
  }
  const std::string expected = decode_latin1_reference(mixed.data(), mixed.size());

  for (const size_t chunk_size : {1, 15, 16, 17, 31, 32, 33}) {
    void* parser = csv_parser_create(1, ',');
    REQUIRE(parser != nullptr);
    for (size_t offset = 0; offset < mixed.size(); offset += chunk_size) {
      const size_t len = std::min(chunk_size, mixed.size() - offset);
      void* partial = csv_parser_write_batch(parser, mixed.data() + offset, len, false);
      REQUIRE(partial != nullptr);
      REQUIRE(csv_batch_row_count(partial) == 0);
      csv_batch_destroy(partial);
    }

    static constexpr uint8_t newline = '\n';
    void* batch = csv_parser_write_batch(parser, &newline, 1, true);
    csv_parser_destroy(parser);
    REQUIRE(batch != nullptr);
    REQUIRE(csv_batch_row_count(batch) == 1);
    const auto* data = reinterpret_cast<const char*>(csv_batch_data_ptr(batch));
    const auto data_len = static_cast<size_t>(csv_batch_data_len(batch));
    REQUIRE(std::string(data, data_len) == expected);
    csv_batch_destroy(batch);
  }
}

TEST_CASE("native C ABI batch parses dense escaped quotes before close") {
  std::string escaped_quotes;
  for (int i = 0; i < 96; ++i) {
    escaped_quotes += "\"\"";
  }

  const std::string input =
      "\"id\";\"payload\";\"tail\"\r\n\"1\";\"" + escaped_quotes + "end\";\"after\"\r\n\"2\";\"plain\";\"last\"\n";

  void* parser = csv_parser_create(0, ';');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true);
  csv_parser_destroy(parser);

  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 3);
  REQUIRE(csv_batch_total_fields(batch) == 9);

  const auto* data = reinterpret_cast<const char*>(csv_batch_data_ptr(batch));
  const auto len = static_cast<size_t>(csv_batch_data_len(batch));
  const std::string values(data, len);
  REQUIRE(values.find(std::string(96, '"') + "end") != std::string::npos);
  REQUIRE(values.find("after") != std::string::npos);
  REQUIRE(values.find("last") != std::string::npos);

  csv_batch_destroy(batch);
}

TEST_CASE("native C ABI fixed batch allows quoted newlines") {
  const std::string first = "\"1\";\"Ana\nA\";\"S";
  const std::string second = "P\"\n\"2\";\"Joao\";\"RJ\"\n";

  void* parser = csv_parser_create(0, ';');
  REQUIRE(parser != nullptr);
  void* first_batch =
      csv_parser_write_fixed_batch(parser, reinterpret_cast<const uint8_t*>(first.data()), first.size(), false, 3);
  REQUIRE(first_batch != nullptr);
  REQUIRE(csv_batch_row_count(first_batch) == 0);
  csv_batch_destroy(first_batch);

  void* second_batch =
      csv_parser_write_fixed_batch(parser, reinterpret_cast<const uint8_t*>(second.data()), second.size(), false, 3);
  REQUIRE(second_batch != nullptr);
  REQUIRE(csv_batch_row_count(second_batch) == 2);
  REQUIRE(csv_batch_total_fields(second_batch) == 6);

  void* end_batch = csv_parser_finish_fixed_batch(parser, 3);
  csv_parser_destroy(parser);
  REQUIRE(end_batch != nullptr);
  REQUIRE(csv_batch_row_count(end_batch) == 0);

  csv_batch_destroy(second_batch);
  csv_batch_destroy(end_batch);
}

TEST_CASE("native C ABI exposes 64-bit batch offsets") {
  const std::string input = "a,b\n";
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true);
  csv_parser_destroy(parser);

  REQUIRE(batch != nullptr);
  const uint64_t* row_offsets = csv_batch_row_offsets_ptr(batch);
  const uint64_t* field_offsets = csv_batch_field_offsets_ptr(batch);
  REQUIRE(row_offsets != nullptr);
  REQUIRE(field_offsets != nullptr);
  REQUIRE(row_offsets[0] == 0);
  REQUIRE(row_offsets[1] == 2);
  REQUIRE(field_offsets[0] == 0);
  REQUIRE(field_offsets[1] == 1);
  REQUIRE(field_offsets[2] == 2);
  csv_batch_destroy(batch);
}

TEST_CASE("native C ABI Latin-1 batch kernel preserves chunked rows and UTF-8 parity") {
  const std::string first_chunk = "\"a\"";
  std::string second_chunk = "\"b\";x";
  second_chunk.push_back(static_cast<char>(0xE3));
  second_chunk.push_back('\r');
  const std::string final_chunk = "\n\"done\"\"now\";last";

  for (const int encoding : {0, 1}) {
    for (const bool strict : {false, true}) {
      void* parser = csv_parser_create(encoding, ';');
      REQUIRE(parser != nullptr);

      void* first = write_batch_mode(parser, strict, reinterpret_cast<const uint8_t*>(first_chunk.data()),
                                     first_chunk.size(), false);
      REQUIRE(first != nullptr);
      REQUIRE(csv_batch_row_count(first) == 0);
      REQUIRE(csv_batch_total_fields(first) == 0);
      REQUIRE(csv_batch_data_len(first) == 0);
      csv_batch_destroy(first);

      void* second = write_batch_mode(parser, strict, reinterpret_cast<const uint8_t*>(second_chunk.data()),
                                      second_chunk.size(), false);
      const std::string encoded_value = encoding == 0 ? std::string({'x', static_cast<char>(0xE3)}) : "x\xC3\xA3";
      require_two_field_batch(second, "a\"b", encoded_value);
      csv_batch_destroy(second);

      void* final = write_batch_mode(parser, strict, reinterpret_cast<const uint8_t*>(final_chunk.data()),
                                     final_chunk.size(), true);
      require_two_field_batch(final, "done\"now", "last");
      csv_batch_destroy(final);
      csv_parser_destroy(parser);
    }
  }
}

TEST_CASE("native C ABI Latin-1 strict batch kernel rejects malformed quotes") {
  const std::string unescaped = "bad\"quote,ok\n";
  const std::string unterminated = "a,\"open";

  void* parser = csv_parser_create(1, ',');
  REQUIRE(parser != nullptr);
  void* invalid =
      csv_parser_write_strict_batch(parser, reinterpret_cast<const uint8_t*>(unescaped.data()), unescaped.size(), true);
  REQUIRE(invalid == nullptr);
  REQUIRE(std::string(csv_parser_last_error(parser)) ==
          "strict CSV quote syntax error: unescaped quote in unquoted field at record 1, field 1");
  csv_parser_destroy(parser);

  parser = csv_parser_create(1, ',');
  REQUIRE(parser != nullptr);
  invalid = csv_parser_write_strict_batch(parser, reinterpret_cast<const uint8_t*>(unterminated.data()),
                                          unterminated.size(), true);
  REQUIRE(invalid == nullptr);
  REQUIRE(std::string(csv_parser_last_error(parser)) ==
          "strict CSV quote syntax error: unterminated quoted field at record 1, field 2");
  csv_parser_destroy(parser);

  parser = csv_parser_create(1, ',');
  REQUIRE(parser != nullptr);
  void* permissive =
      csv_parser_write_batch(parser, reinterpret_cast<const uint8_t*>(unescaped.data()), unescaped.size(), true);
  require_two_field_batch(permissive, "bad\"quote", "ok");
  csv_batch_destroy(permissive);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI Latin-1 strict batch kernel preserves column validation across writes") {
  const std::string first_row = "a,b\n";
  const std::string mismatched_row = "c\n";

  void* parser = csv_parser_create(1, ',');
  REQUIRE(parser != nullptr);
  void* first = csv_parser_write_strict_batch(parser, reinterpret_cast<const uint8_t*>(first_row.data()),
                                              first_row.size(), false);
  require_two_field_batch(first, "a", "b");
  csv_batch_destroy(first);

  void* mismatch = csv_parser_write_strict_batch(parser, reinterpret_cast<const uint8_t*>(mismatched_row.data()),
                                                 mismatched_row.size(), true);
  REQUIRE(mismatch == nullptr);
  REQUIRE(std::string(csv_parser_last_error(parser)) == "strict CSV row column count mismatch at record 2, field 1");
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI validates projection limits before allocation") {
  SECTION("maximum projection length and column index are accepted") {
    std::vector<uint32_t> selected_columns(2024);
    for (uint32_t index = 0; index < selected_columns.size(); ++index) {
      selected_columns[index] = index;
    }
    selected_columns.back() = 2024;

    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    void* batch = csv_parser_write_projected_batch(parser, nullptr, 0, true, true, selected_columns.data(),
                                                   selected_columns.size(), false, 0, nullptr, 0);
    REQUIRE(batch != nullptr);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
    csv_batch_destroy(batch);
    csv_parser_destroy(parser);
  }

  SECTION("projection length above maximum is rejected") {
    std::vector<uint32_t> selected_columns(2025);
    for (uint32_t index = 0; index < selected_columns.size(); ++index) {
      selected_columns[index] = index;
    }

    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_projected_batch(parser, nullptr, 0, true, true, selected_columns.data(),
                                             selected_columns.size(), false, 0, nullptr, 0) == nullptr);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("length") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("duplicate projected columns are rejected") {
    const uint32_t selected_columns[] = {2, 2};
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_projected_batch(parser, nullptr, 0, true, true, selected_columns,
                                             std::size(selected_columns), false, 0, nullptr, 0) == nullptr);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("duplicates") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("column index above maximum is rejected") {
    const uint32_t selected_columns[] = {2025};
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_projected_batch(parser, nullptr, 0, true, true, selected_columns,
                                             std::size(selected_columns), false, 0, nullptr, 0) == nullptr);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("2024") != std::string_view::npos);
    csv_parser_destroy(parser);
  }
}

TEST_CASE("native C ABI validates filter column indexes") {
  SECTION("maximum filter column index is accepted") {
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_equals(parser, nullptr, 0, true, 2024, nullptr, 0) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
    csv_parser_destroy(parser);
  }

  SECTION("filter column index above maximum is rejected") {
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_equals(parser, nullptr, 0, true, 2025, nullptr, 0) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("2024") != std::string_view::npos);
    csv_parser_destroy(parser);
  }
}

TEST_CASE("per-write projection can reorder remaining columns of an unfinished row") {
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  const uint32_t ordered[] = {0, 1, 2};
  const uint32_t reordered[] = {0, 2, 1};
  const uint8_t prefix[] = {'a', ','};
  const uint8_t suffix[] = {'b', ',', 'c', '\n'};
  std::vector<std::vector<std::string>> rows;
  append_batch_rows(
      csv_parser_write_projected_batch(parser, prefix, sizeof(prefix), false, true, ordered, 3, false, 0, nullptr, 0),
      rows);
  REQUIRE(rows.empty());
  append_batch_rows(
      csv_parser_write_projected_batch(parser, suffix, sizeof(suffix), true, true, reordered, 3, false, 0, nullptr, 0),
      rows);
  csv_parser_destroy(parser);
  REQUIRE(rows == std::vector<std::vector<std::string>>{{"a", "c", "b"}});
}

TEST_CASE("native prepared configuration owns caller buffers across chunk boundaries") {
  const std::string input = "alpha,SP,1,\"a\"\"b\r\nc\"\r\nalpine,RJ,2,ignored\r\n"
                            "alba,MG,1,ignored\nalbatross,RJ,3,last";
  const std::vector<std::vector<std::string>> expected = {
      {"alpha", "SP", "1", "a\"b\r\nc"},
      {"albatross", "RJ", "3", "last"},
  };
  const std::vector<std::vector<uint32_t>> projections = {{}, {0, 3, 5}, {3, 0, 5}};

  for (const bool count_only : {false, true}) {
    for (const auto& projection : projections) {
      for (size_t split = 0; split <= input.size(); ++split) {
        CAPTURE(count_only, projection, split);
        void* parser = csv_parser_create(0, ',');
        REQUIRE(parser != nullptr);
        {
          auto columns = projection;
          std::string values = "alSPRJ^[13]$";
          uint32_t value_offsets[] = {0, 2, 4, 6, 12};
          uint32_t filters[] = {
              3, 0, 0, 1, // column 0 starts with "al"
              2, 1, 1, 2, // column 1 is in {"SP", "RJ"}
              4, 2, 3, 1, // column 2 matches "^[13]$"
              7, 3, 0, 0, // all three leaves
          };
          REQUIRE(csv_parser_prepare(parser, !projection.empty(), columns.data(), columns.size(), filters, 4,
                                     reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 4));
          // Caller storage is overwritten and released before either chunk is parsed.
          std::fill(columns.begin(), columns.end(), 0);
          std::fill(std::begin(filters), std::end(filters), 0);
          std::fill(values.begin(), values.end(), 'x');
          std::fill(std::begin(value_offsets), std::end(value_offsets), 0);
        }

        std::vector<std::vector<std::string>> actual;
        uint64_t count = 0;
        for (const bool final : {false, true}) {
          const size_t offset = final ? split : 0;
          const size_t len = final ? input.size() - split : split;
          const auto* data = reinterpret_cast<const uint8_t*>(input.data() + offset);
          if (count_only) {
            count += csv_parser_write_prepared_count(parser, data, len, final);
          } else {
            append_batch_rows(csv_parser_write_prepared_batch(parser, data, len, final), actual);
          }
          REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
        }
        csv_parser_destroy(parser);

        if (count_only) {
          REQUIRE(count == expected.size());
        } else if (projection.empty()) {
          REQUIRE(actual == expected);
        } else {
          std::vector<std::vector<std::string>> selected;
          for (const auto& row : expected) {
            auto& fields = selected.emplace_back();
            for (const uint32_t column : projection) {
              fields.push_back(column < row.size() ? row[column] : "");
            }
          }
          REQUIRE(actual == selected);
        }
      }
    }
  }
}

TEST_CASE("native prepared parser preserves empty projections and empty filter values") {
  const std::string input = ",first\r\nno,skip\n,last";
  const uint32_t columns[] = {0};
  const uint32_t value_offsets[] = {0, 0};
  const uint32_t filters[] = {1, 0, 0, 1};

  for (const bool count_only : {false, true}) {
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_prepare(parser, true, columns, 0, filters, 1, nullptr, 0, value_offsets, 1));
    std::vector<std::vector<std::string>> actual;
    uint64_t count = 0;
    for (const char& byte : input) {
      const auto* data = reinterpret_cast<const uint8_t*>(&byte);
      if (count_only) {
        count += csv_parser_write_prepared_count(parser, data, 1, false);
      } else {
        append_batch_rows(csv_parser_write_prepared_batch(parser, data, 1, false), actual);
      }
    }
    if (count_only) {
      count += csv_parser_write_prepared_count(parser, nullptr, 0, true);
      REQUIRE(count == 2);
    } else {
      append_batch_rows(csv_parser_write_prepared_batch(parser, nullptr, 0, true), actual);
      REQUIRE(actual == std::vector<std::vector<std::string>>(2));
    }
    REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
    csv_parser_destroy(parser);
  }
}

TEST_CASE("native prepared parser requires preparation and supports reset") {
  const uint32_t value_offsets[] = {0};
  const std::string first = "old,\"unfinished";
  const std::string replacement = "new,value\n";
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_prepared_batch(parser, nullptr, 0, true) == nullptr);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).find("prepared configuration") != std::string_view::npos);
  csv_parser_reset(parser);

  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, value_offsets, 0));
  void* partial =
      csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(first.data()), first.size(), false);
  REQUIRE(partial != nullptr);
  REQUIRE(csv_batch_row_count(partial) == 0);
  csv_batch_destroy(partial);
  REQUIRE_FALSE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, value_offsets, 0));
  csv_parser_reset(parser);

  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, value_offsets, 0));
  void* batch = csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(replacement.data()),
                                                replacement.size(), true);
  require_two_field_batch(batch, "new", "value");
  REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("stream reset keeps prepared filters and projection after a partial row") {
  const uint32_t columns[] = {1};
  const uint32_t filters[] = {1, 0, 0, 1};
  const uint8_t values[] = {'y'};
  const uint32_t offsets[] = {0, 1};
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_prepare(parser, true, columns, 1, filters, 1, values, 1, offsets, 1));
  std::vector<std::vector<std::string>> rows;
  const std::string partial = "y,\"unfinished";
  append_batch_rows(
      csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(partial.data()), partial.size(), false),
      rows);
  REQUIRE(rows.empty());
  csv_parser_reset_stream(parser);
  const std::string replacement = "n,skip\ny,keep";
  append_batch_rows(csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(replacement.data()),
                                                    replacement.size(), true),
                    rows);
  REQUIRE(rows == std::vector<std::vector<std::string>>{{"keep"}});
  csv_parser_destroy(parser);
}

TEST_CASE("native prepared count distinguishes errors from zero matches") {
  constexpr uint64_t error_result = std::numeric_limits<uint64_t>::max();
  REQUIRE(csv_parser_write_prepared_count(nullptr, nullptr, 0, true) == error_result);

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_prepared_count(parser, nullptr, 0, true) == error_result);
  REQUIRE(std::string_view(csv_parser_last_error(parser)) == "parser has no prepared configuration");
  csv_parser_reset(parser);

  const std::string value = "keep";
  const uint32_t value_offsets[] = {0, 4};
  const uint32_t filters[] = {1, 0, 0, 1};
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, filters, 1, reinterpret_cast<const uint8_t*>(value.data()),
                             value.size(), value_offsets, 1));

  SECTION("invalid input retains its error on later writes") {
    REQUIRE(csv_parser_write_prepared_count(parser, nullptr, 1, false) == error_result);
    REQUIRE(std::string_view(csv_parser_last_error(parser)) == "prepared parser input is invalid");
    REQUIRE(csv_parser_write_prepared_count(parser, nullptr, 0, true) == error_result);
    REQUIRE(std::string_view(csv_parser_last_error(parser)) == "prepared parser input is invalid");
  }

  SECTION("valid zero matches and later matching rows remain counts") {
    const std::string rejected = "drop\n";
    REQUIRE(csv_parser_write_prepared_count(parser, reinterpret_cast<const uint8_t*>(rejected.data()), rejected.size(),
                                            false) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
    REQUIRE(csv_parser_write_prepared_count(parser, reinterpret_cast<const uint8_t*>(value.data()), value.size(),
                                            true) == 1);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  }

  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI evaluates AND filters across columns and chunks") {
  const std::string input = "alpha,SP,1\nalpine,RJ,2\nalbatross,SP,3\nalpha,SP\n";
  const std::string values = "alSP13";
  const uint32_t value_offsets[] = {0, 2, 4, 5, 6};
  const uint32_t filters[] = {
      3, 0, 0, 1, // starts with "al"
      1, 1, 1, 1, // equals "SP"
      2, 2, 2, 2, // in {"1", "3"}
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  uint64_t rows = 0;
  for (size_t index = 0; index < input.size(); ++index) {
    rows += csv_parser_write_count_where_all(parser, reinterpret_cast<const uint8_t*>(input.data() + index), 1, false,
                                             filters, 3, reinterpret_cast<const uint8_t*>(values.data()), values.size(),
                                             value_offsets, 4);
  }
  rows += csv_parser_finish_count_where_all(parser, filters, 3, reinterpret_cast<const uint8_t*>(values.data()),
                                            values.size(), value_offsets, 4);
  REQUIRE(rows == 2);
  csv_parser_destroy(parser);

  const uint32_t selected_columns[] = {0, 2};
  parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, true, selected_columns,
      std::size(selected_columns), filters, 3, reinterpret_cast<const uint8_t*>(values.data()), values.size(),
      value_offsets, 4);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 2);
  REQUIRE(csv_batch_total_fields(batch) == 4);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), csv_batch_data_len(batch)) ==
          "alpha1albatross3");
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI materializes filtered unprojected rows directly across chunks") {
  const std::string first_chunk = "a,keep,tail\nb,drop,ign";
  const std::string second_chunk = "ored\nc,keep\n";
  const std::string values = "keep";
  const uint32_t value_offsets[] = {0, 4};
  const uint32_t filters[] = {1, 1, 0, 1}; // column 1 equals "keep"

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* first = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(first_chunk.data()), first_chunk.size(), false, false, nullptr, 0,
      filters, 1, reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 1);
  REQUIRE(first != nullptr);
  REQUIRE(csv_batch_row_count(first) == 1);
  REQUIRE(csv_batch_total_fields(first) == 3);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(first)), csv_batch_data_len(first)) ==
          "akeeptail");
  csv_batch_destroy(first);

  void* second = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(second_chunk.data()), second_chunk.size(), true, false, nullptr, 0,
      filters, 1, reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 1);
  REQUIRE(second != nullptr);
  REQUIRE(csv_batch_row_count(second) == 1);
  REQUIRE(csv_batch_total_fields(second) == 2);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(second)), csv_batch_data_len(second)) ==
          "ckeep");
  csv_batch_destroy(second);
  csv_parser_destroy(parser);

  parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  const std::string split_first = "a,ke";
  const std::string split_second = "ep,tail\n";
  first = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(split_first.data()), split_first.size(), false, false, nullptr, 0,
      filters, 1, reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 1);
  REQUIRE(first != nullptr);
  REQUIRE(csv_batch_row_count(first) == 0);
  REQUIRE(csv_batch_total_fields(first) == 0);
  csv_batch_destroy(first);

  second = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(split_second.data()), split_second.size(), true, false, nullptr, 0,
      filters, 1, reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 1);
  REQUIRE(second != nullptr);
  REQUIRE(csv_batch_row_count(second) == 1);
  REQUIRE(csv_batch_total_fields(second) == 3);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(second)), csv_batch_data_len(second)) ==
          "akeeptail");
  csv_batch_destroy(second);
  csv_parser_destroy(parser);
}

TEST_CASE("private Latin-1 rows preserve raw bytes and UTF-8 filters across chunk splits") {
  const std::string e_acute(1, static_cast<char>(0xE9));
  const std::string c_cedilla(1, static_cast<char>(0xE7));
  const std::string values =
      decode_latin1_reference(reinterpret_cast<const uint8_t*>(e_acute.data()), e_acute.size()) + "EX";
  const uint32_t value_offsets[] = {0, 2, 4};
  const uint32_t filters[] = {
      1, 2, 0, 1, // column 2 equals UTF-8 e-acute
      5, 3, 1, 1, // column 3 is not "EX"
  };
  const std::string input = e_acute + ",\"q\"\"\n" + c_cedilla + "\"," + e_acute + ",OK\r\n" + c_cedilla +
                            ",\"rollback\"\"value\",drop,\"skip\r\nthis\"\r\n" + e_acute + ",," + e_acute + ",EX\n" +
                            c_cedilla + ",\"last\"\"" + e_acute + "\"," + e_acute + ",OK";
  const std::vector<std::vector<std::string>> expected = {
      {e_acute, "q\"\n" + c_cedilla, e_acute, "OK"},
      {c_cedilla, "last\"" + e_acute, e_acute, "OK"},
  };
  const std::vector<std::vector<uint32_t>> projections = {{}, {0, 1, 2, 3, 5}, {3, 1, 5, 0, 2}};

  for (const auto& projection : projections) {
    for (size_t split = 0; split <= input.size(); ++split) {
      CAPTURE(projection, split);
      void* parser = csv_parser_create_latin1_rows(',');
      REQUIRE(parser != nullptr);
      size_t emitted_rows = 0;
      for (const bool final : {false, true}) {
        const size_t offset = final ? split : 0;
        const size_t len = final ? input.size() - split : split;
        void* batch = csv_parser_write_projected_batch_where_all(
            parser, reinterpret_cast<const uint8_t*>(input.data() + offset), len, final, !projection.empty(),
            projection.empty() ? nullptr : projection.data(), projection.size(), filters, 2,
            reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 2);
        REQUIRE(batch != nullptr);
        REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
        const uint64_t* row_offsets = csv_batch_row_offsets_ptr(batch);
        const uint64_t* field_offsets = csv_batch_field_offsets_ptr(batch);
        const uint8_t* data = csv_batch_data_ptr(batch);
        REQUIRE(row_offsets[0] == 0);
        REQUIRE(field_offsets[0] == 0);
        for (uint64_t row = 0; row < csv_batch_row_count(batch); ++row) {
          REQUIRE(emitted_rows < expected.size());
          const auto& expected_row = expected[emitted_rows++];
          const size_t columns = projection.empty() ? expected_row.size() : projection.size();
          REQUIRE(row_offsets[row + 1] - row_offsets[row] == columns);
          for (size_t column = 0; column < columns; ++column) {
            const size_t source_column = projection.empty() ? column : projection[column];
            const std::string_view expected_value = source_column < expected_row.size()
                                                        ? std::string_view(expected_row[source_column])
                                                        : std::string_view{};
            const uint64_t field = row_offsets[row] + column;
            const uint64_t start = field_offsets[field];
            const uint64_t end = field_offsets[field + 1];
            REQUIRE(end >= start);
            REQUIRE(end <= csv_batch_data_len(batch));
            REQUIRE(end - start == expected_value.size());
            if (!expected_value.empty()) {
              REQUIRE(std::string_view(reinterpret_cast<const char*>(data + start), end - start) == expected_value);
            }
          }
        }
        REQUIRE(row_offsets[csv_batch_row_count(batch)] == csv_batch_total_fields(batch));
        REQUIRE(field_offsets[csv_batch_total_fields(batch)] == csv_batch_data_len(batch));
        csv_batch_destroy(batch);
      }
      REQUIRE(emitted_rows == expected.size());
      csv_parser_destroy(parser);
    }
  }
}

TEST_CASE("prepared Latin-1 rows match ASCII predicates across quoted records, fallbacks and chunk splits") {
  const uint8_t values[] = "okX";
  const uint32_t offsets[] = {0, 2, 3};
  const uint32_t filters[] = {
      1, 0, 0, 1, // column 0 equals "ok"
      5, 2, 1, 1, // column 2 differs from "X"
      7, 2, 0, 0, // both leaves must match
  };
  const std::string binary{char(0), static_cast<char>(0xE9)};
  const std::string input = "\"ok\";\"a;\r\nb\";\"" + binary + "\"\n" +
                            "\"ok\";\"missing column\"\n"
                            "\"drop\";\"\";\"y\"\n"
                            "\"ok\";\"skip\";\"X\"\n"
                            "\"ok\";\"a\"\"b\";\"\"\n"
                            "\"ok\";\"crlf\";\"y\"\r\n"
                            "\"ok\";plain;\"y\"\n"
                            "\"ok\";\"d\"\"e\";\"y\"\n"
                            "\"ok\";\"\";\"y\"\n"
                            "\"ok\";\"eof\";\"y\"";
  const std::vector<std::vector<std::string>> expected = {
      {"ok", "a;\r\nb", binary}, {"ok", "a\"b", ""}, {"ok", "crlf", "y"}, {"ok", "plain", "y"},
      {"ok", "d\"e", "y"},       {"ok", "", "y"},    {"ok", "eof", "y"},
  };

  const auto* data = reinterpret_cast<const uint8_t*>(input.data());
  for (size_t split = 0; split <= input.size(); ++split) {
    CAPTURE(split);
    for (bool spans : {false, true}) {
      void* parser = spans ? csv_parser_create_latin1_rows_with_quoted_spans(';') : csv_parser_create_latin1_rows(';');
      REQUIRE(parser != nullptr);
      REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, filters, 3, values, 3, offsets, 2));
      std::vector<std::vector<std::string>> actual;
      std::vector<uint8_t> flags;
      append_batch_rows(csv_parser_write_prepared_batch(parser, data, split, false), actual, spans ? &flags : nullptr);
      append_batch_rows(csv_parser_write_prepared_batch(parser, data + split, input.size() - split, true), actual,
                        spans ? &flags : nullptr);
      csv_parser_destroy(parser);
      REQUIRE(actual == expected);
      if (spans && split == input.size()) {
        REQUIRE(flags.front() == 1);
        REQUIRE(flags[1] == 0);     // escaped quotes
        REQUIRE(flags[2] == 1);     // complete CRLF record
        REQUIRE(flags.back() == 0); // EOF without a terminator
      }
    }
  }
}

TEST_CASE("private Latin-1 compact batches expose field offsets for quoted and packed rows") {
  const uint8_t input[] = "\"a\";\"\xe9\"\n\"b\";\"\"\nplain;z\n";
  const uint32_t values[] = {0};
  const uint32_t expected[] = {0, 4, 8, 12, 15, 20, 21};
  void* parser = csv_parser_create_latin1_quoted_rows(';', 2);
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, values, 0));
  const uint32_t* compact = nullptr;
  void* batch = csv_parser_write_prepared_compact_batch(parser, input, sizeof(input) - 1, true, &compact);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 3);
  REQUIRE(csv_batch_total_fields(batch) == 6);
  REQUIRE(csv_batch_field_offsets_ptr(batch) == nullptr);
  REQUIRE(compact != nullptr);
  REQUIRE(std::equal(std::begin(expected), std::end(expected), compact));
  REQUIRE(csv_batch_data_len(batch) == expected[6]);
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);

  parser = csv_parser_create_latin1_quoted_rows(';', 2);
  const uint32_t projection[] = {1};
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_prepare(parser, true, projection, 1, nullptr, 0, nullptr, 0, values, 0));
  compact = expected;
  batch = csv_parser_write_prepared_compact_batch(parser, input, sizeof(input) - 1, true, &compact);
  REQUIRE(batch != nullptr);
  REQUIRE(compact == nullptr);
  REQUIRE(csv_batch_field_offsets_ptr(batch) != nullptr);
  REQUIRE(csv_batch_total_fields(batch) == 3);
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("prepared Latin-1 writes reuse released buffers and reset their contents") {
  const uint32_t values[] = {0};
  const uint8_t quoted[] = "\"long first field\";\"another field\"\n\"a\";\"b\"\n";
  const uint8_t packed[] = "other;row\n";
  const uint8_t short_row[] = "x;\n";
  void* parser = csv_parser_create_latin1_quoted_rows(';', 2);
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, values, 0));

  const uint32_t* offsets = nullptr;
  void* first = csv_parser_write_prepared_compact_batch(parser, quoted, sizeof(quoted) - 1, false, &offsets);
  REQUIRE(first != nullptr);
  REQUIRE(offsets != nullptr);
  REQUIRE(csv_batch_row_count(first) == 2);
  REQUIRE(csv_batch_quoted_rows_ptr(first) != nullptr);
  const auto data_address = reinterpret_cast<uintptr_t>(csv_batch_data_ptr(first));
  const auto field_address = reinterpret_cast<uintptr_t>(offsets);
  const auto row_address = reinterpret_cast<uintptr_t>(csv_batch_row_offsets_ptr(first));

  void* outstanding = csv_parser_write_prepared_compact_batch(parser, packed, sizeof(packed) - 1, false, &offsets);
  REQUIRE(outstanding != nullptr);
  REQUIRE(outstanding != first);
  REQUIRE(csv_batch_row_count(first) == 2);
  REQUIRE(csv_parser_recycle_batch(parser, first));

  void* reused = csv_parser_write_prepared_compact_batch(parser, short_row, sizeof(short_row) - 1, false, &offsets);
  REQUIRE(reused != nullptr);
  REQUIRE(reinterpret_cast<uintptr_t>(csv_batch_data_ptr(reused)) == data_address);
  REQUIRE(reinterpret_cast<uintptr_t>(offsets) == field_address);
  REQUIRE(reinterpret_cast<uintptr_t>(csv_batch_row_offsets_ptr(reused)) == row_address);
  REQUIRE(csv_batch_quoted_rows_ptr(reused) == nullptr);
  REQUIRE(csv_batch_row_count(reused) == 1);
  REQUIRE(csv_batch_total_fields(reused) == 2);
  REQUIRE(csv_batch_row_offsets_ptr(reused)[0] == 0);
  REQUIRE(offsets[0] == 0);
  REQUIRE(offsets[1] == 1);
  REQUIRE(offsets[2] == 1);
  REQUIRE(csv_batch_data_len(reused) == 1);
  REQUIRE(*csv_batch_data_ptr(reused) == 'x');
  REQUIRE(std::string_view(reinterpret_cast<const char*>(csv_batch_data_ptr(outstanding)),
                           csv_batch_data_len(outstanding)) == "otherrow");
  csv_batch_destroy(outstanding);
  REQUIRE(csv_parser_recycle_batch(parser, reused));
  csv_parser_destroy(parser);
}

TEST_CASE("the batch pipeline keeps the previous batch readable and preserves a split record") {
  const uint32_t values[] = {0};
  const uint8_t first[] = "\"1\";\"\xe9\"\r\n\"2\";\"split";
  const uint8_t second[] = " field\"\n";
  const uint8_t pending[] = "\"3\";\"pending\"\n";
  auto parser = std::unique_ptr<void, decltype(&csv_parser_destroy)>(csv_parser_create_latin1_quoted_rows(';', 2),
                                                                     csv_parser_destroy);
  REQUIRE(parser);
  REQUIRE(csv_parser_prepare(parser.get(), false, nullptr, 0, nullptr, 0, nullptr, 0, values, 0));
  auto pipeline = std::unique_ptr<void, decltype(&csv_parser_batch_pipeline_destroy)>(
      csv_parser_batch_pipeline_start(parser.get(), true), csv_parser_batch_pipeline_destroy);
  REQUIRE(pipeline);
  REQUIRE(csv_parser_batch_pipeline_submit(pipeline.get(), first, sizeof(first) - 1, false));
  REQUIRE_FALSE(csv_parser_batch_pipeline_submit(pipeline.get(), second, sizeof(second) - 1, false));
  const uint32_t* offsets = nullptr;
  auto batch = std::unique_ptr<void, decltype(&csv_batch_destroy)>(
      csv_parser_batch_pipeline_take(pipeline.get(), &offsets), csv_batch_destroy);
  REQUIRE(batch);
  REQUIRE(csv_batch_row_count(batch.get()) == 1);
  REQUIRE(offsets != nullptr);
  REQUIRE(csv_parser_batch_pipeline_submit(pipeline.get(), second, sizeof(second) - 1, false));
  REQUIRE(offsets[1] == 4);
  REQUIRE(csv_batch_data_ptr(batch.get())[5] == 0xe9);
  csv_parser_batch_pipeline_recycle(pipeline.get(), batch.release());
  batch.reset(csv_parser_batch_pipeline_take(pipeline.get(), &offsets));
  REQUIRE(batch);
  REQUIRE(csv_batch_row_count(batch.get()) == 1);
  REQUIRE(offsets != nullptr);
  REQUIRE(std::string_view(reinterpret_cast<const char*>(csv_batch_data_ptr(batch.get())),
                           csv_batch_data_len(batch.get())) == "2split field");
  csv_parser_batch_pipeline_recycle(pipeline.get(), batch.release());
  REQUIRE(csv_parser_batch_pipeline_submit(pipeline.get(), pending, sizeof(pending) - 1, false));
}

TEST_CASE("prepared Latin-1 writes release oversized batch buffers") {
  const uint32_t values[] = {0};
  const uint8_t newline[] = "\n";
  void* parser = csv_parser_create_latin1_quoted_rows(';', 1);
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, values, 0));
  const uint32_t* offsets = nullptr;

  SECTION("a carried record outgrows the current input chunk") {
    const std::string input(256 * 1024, 'a');
    void* pending = csv_parser_write_prepared_compact_batch(parser, reinterpret_cast<const uint8_t*>(input.data()),
                                                            input.size(), false, &offsets);
    REQUIRE(pending != nullptr);
    REQUIRE(csv_batch_row_count(pending) == 0);
    REQUIRE(csv_parser_recycle_batch(parser, pending));
    void* batch = csv_parser_write_prepared_compact_batch(parser, newline, sizeof(newline) - 1, true, &offsets);
    REQUIRE(batch != nullptr);
    REQUIRE(csv_batch_row_count(batch) == 1);
    REQUIRE(csv_batch_data_len(batch) == input.size());
    REQUIRE_FALSE(csv_parser_recycle_batch(parser, batch));
  }

  SECTION("a large chunk exceeds the absolute retention limit") {
    std::string input(9 * 1024 * 1024, 'b');
    input.push_back('\n');
    void* batch = csv_parser_write_prepared_compact_batch(parser, reinterpret_cast<const uint8_t*>(input.data()),
                                                          input.size(), true, &offsets);
    REQUIRE(batch != nullptr);
    REQUIRE(csv_batch_row_count(batch) == 1);
    REQUIRE(csv_batch_data_len(batch) == input.size() - 1);
    REQUIRE_FALSE(csv_parser_recycle_batch(parser, batch));
  }
  csv_parser_destroy(parser);
}

TEST_CASE("bounded Latin-1 rows use the record budget at each complete quoted record") {
  const size_t cap = 12;
  const std::string prefix = "\"a\";\"b\"\n\"c\";\"123456\"\r";
  const std::string input = prefix + "\n\"n\";\"o\"\r\"k\";\"v\"\n\"m\";\"d\"\"e\"\n\"p\";\"abcdef\"\n";
  const auto* data = reinterpret_cast<const uint8_t*>(input.data());
  const uint32_t values[] = {0};
  const std::vector<std::vector<std::string>> expected = {
      {"a", "b"}, {"c", "123456"}, {"n", "o"}, {"k", "v"}, {"m", "d\"e"}, {"p", "abcdef"},
  };
  for (bool strict : {false, true}) {
    for (size_t split : {size_t{0}, prefix.size() - 1, prefix.size()}) {
      CAPTURE(strict, split);
      void* parser = csv_parser_create_latin1_quoted_rows(';', 2);
      REQUIRE(parser != nullptr);
      csv_parser_set_validation(parser, strict, false, cap);
      REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, values, 0));
      std::vector<std::vector<std::string>> actual;
      std::vector<uint8_t> flags;
      append_batch_rows(csv_parser_write_prepared_batch(parser, data, split, false), actual, &flags);
      append_batch_rows(csv_parser_write_prepared_batch(parser, data + split, input.size() - split, true), actual,
                        &flags);
      csv_parser_destroy(parser);
      REQUIRE(actual == expected);
      if (split == 0) {
        REQUIRE(flags == std::vector<uint8_t>{1, 1, 0, 1, 0, 1});
      }
    }
  }
}

TEST_CASE("compact field offsets promote without truncating their previous values") {
  const uint64_t maximum = std::numeric_limits<uint32_t>::max();
  csv_native::csv_field_offsets offsets(true);
  offsets.push_back(maximum - 1);
  offsets.append(1, maximum,
                 [&](auto* ends) { ends[0] = static_cast<std::remove_pointer_t<decltype(ends)>>(maximum); });
  REQUIRE(offsets.narrow_data() != nullptr);
  REQUIRE(offsets.wide_data() == nullptr);
  REQUIRE(offsets.back() == maximum);

  const uint64_t beyond = maximum + 1;
  if (GENERATE(false, true)) {
    offsets.push_back(beyond);
  } else {
    offsets.append(1, beyond,
                   [&](auto* ends) { ends[0] = static_cast<std::remove_pointer_t<decltype(ends)>>(beyond); });
  }
  REQUIRE(offsets.narrow_data() == nullptr);
  REQUIRE(offsets.wide_data() != nullptr);
  REQUIRE(offsets.size() == 4);
  REQUIRE(offsets[0] == 0);
  REQUIRE(offsets[1] == maximum - 1);
  REQUIRE(offsets[2] == maximum);
  REQUIRE(offsets[3] == beyond);
}

TEST_CASE("filtered Latin-1 cleanup copies quoted spans only when the bound fields keep their widths") {
  const bool compact = GENERATE(false, true);
  void* parser = csv_parser_create_latin1_cleanup_rows(';', 3);
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_add_transform(parser, 1, 0)); // trim
  REQUIRE(csv_parser_add_transform(parser, 1, 1)); // upper
  const uint8_t values[] = "ok";
  const uint32_t offsets[] = {0, 2};
  const uint32_t filter[] = {1, 0, 0, 1};
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, filter, 1, values, 2, offsets, 1));
  const std::string input = "\"ok\";\"aBc\";\"\xe9\"\n"
                            "\"no\";\"aBc\";\"\xe9\"\n"
                            "\"ok\";\" a \";\"b\"\n"
                            "\"ok\";\"\xb5\";\"\xe9\"\n";
  const auto* data = reinterpret_cast<const uint8_t*>(input.data());
  const uint32_t* narrow = nullptr;
  void* batch = compact ? csv_parser_write_prepared_compact_batch(parser, data, input.size(), true, &narrow)
                        : csv_parser_write_prepared_batch(parser, data, input.size(), true);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 3);
  REQUIRE(csv_batch_total_fields(batch) == 9);
  const uint32_t expected_offsets[] = {0, 5, 11, 15, 17, 18, 19, 21, 23, 25};
  const auto* wide = csv_batch_field_offsets_ptr(batch);
  if (compact) {
    REQUIRE(wide == nullptr);
    REQUIRE(narrow != nullptr);
    REQUIRE(std::equal(std::begin(expected_offsets), std::end(expected_offsets), narrow));
  } else {
    REQUIRE(wide != nullptr);
    REQUIRE(std::equal(std::begin(expected_offsets), std::end(expected_offsets), wide));
  }
  const auto* flags = csv_batch_quoted_rows_ptr(batch);
  REQUIRE(flags != nullptr);
  REQUIRE(std::vector<uint8_t>(flags, flags + 3) == std::vector<uint8_t>{1, 0, 2});
  const std::string expected = "\"ok\";\"ABC\";\"\xe9\"\nokAbok\xce\x9c\xc3\xa9";
  REQUIRE(std::string_view(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), csv_batch_data_len(batch)) ==
          expected);
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("materialized transformed spans mix raw ASCII and packed UTF-8 across chunk splits") {
  const std::string input = "\"abc\";\"\"\n\" a \";\"b\"\n\"\xe9\";\"c\"\n\"x\";\"yz\"\n";
  const std::vector<std::vector<std::string>> expected = {{"ABC", ""}, {"A", "B"}, {"E", "C"}, {"X", "YZ"}};
  const uint32_t offsets[] = {0};
  for (size_t split = 0; split <= input.size(); ++split) {
    CAPTURE(split);
    void* parser = csv_parser_create(1, ';');
    REQUIRE(parser != nullptr);
    for (uint32_t column = 0; column < 2; ++column) {
      REQUIRE(csv_parser_add_transform(parser, column, 0)); // trim
      REQUIRE(csv_parser_add_transform(parser, column, 1)); // upper
      REQUIRE(csv_parser_add_transform(parser, column, 3)); // unaccent
    }
    REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, offsets, 0));
    csv_parser_enable_transformed_quoted_spans(parser);
    const auto* data = reinterpret_cast<const uint8_t*>(input.data());
    std::vector<std::vector<std::string>> rows;
    std::vector<uint8_t> flags;
    append_batch_rows(csv_parser_write_prepared_batch(parser, data, split, false), rows, &flags);
    append_batch_rows(csv_parser_write_prepared_batch(parser, data + split, input.size() - split, true), rows, &flags);
    csv_parser_destroy(parser);
    REQUIRE(rows == expected);
    if (split == input.size()) {
      REQUIRE(flags == std::vector<uint8_t>{1, 0, 0, 1});
    }
  }
}

TEST_CASE("Latin-1 cleanup changes case independently in the first and last quoted fields") {
  void* parser = csv_parser_create_latin1_cleanup_rows(';', 64);
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_add_transform(parser, 0, 1));  // upper
  REQUIRE(csv_parser_add_transform(parser, 63, 2)); // lower
  const uint8_t value[] = "keep";
  const uint32_t offsets[] = {0, 4};
  const uint32_t filter[] = {1, 1, 0, 1};
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, filter, 1, value, 4, offsets, 1));

  std::string input;
  std::vector<std::vector<std::string>> expected;
  for (const auto first : {"ABC", "aBc"}) {
    for (const auto last : {"xyz", "XyZ"}) {
      input += std::string("\"") + first + "\";\"keep\";";
      for (size_t i = 2; i < 63; ++i)
        input += "\"\";";
      input += std::string("\"") + last + "\"\n";
      auto& row = expected.emplace_back(64);
      row.front() = "ABC";
      row[1] = "keep";
      row.back() = "xyz";
    }
  }
  std::vector<std::vector<std::string>> rows;
  std::vector<uint8_t> flags;
  append_batch_rows(
      csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true), rows,
      &flags);
  csv_parser_destroy(parser);
  REQUIRE(rows == expected);
  REQUIRE(flags == std::vector<uint8_t>(expected.size(), 1));
}

TEST_CASE("empty regex matches preserve raw field bytes and use each column's template") {
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  const std::string_view pattern = "(?:)";
  const std::string_view replacements[] = {"-$&", "$$"};
  for (uint32_t column = 0; column < 2; ++column) {
    const auto replacement = replacements[column];
    REQUIRE(csv_parser_add_transform(parser, column, 9)); // replace_regex
    REQUIRE(csv_parser_transform_pair(parser, column, reinterpret_cast<const uint8_t*>(pattern.data()), pattern.size(),
                                      reinterpret_cast<const uint8_t*>(replacement.data()), replacement.size()));
  }
  const uint32_t offsets[] = {0};
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, offsets, 0));
  const std::string input = "\xe2\x82,\xc3\xa9\n";
  std::vector<std::vector<std::string>> rows;
  append_batch_rows(
      csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true),
      rows);
  csv_parser_destroy(parser);
  REQUIRE(rows == std::vector<std::vector<std::string>>{{"-\xe2-\x82-", "$\xc3\xa9$"}});
}

TEST_CASE("fixed-width Latin-1 quote masks preserve every lane across full blocks and tails") {
  const uint32_t offsets[] = {0};
  const std::vector<uint8_t> expected_flags = {1, 1, 1, 0, 1};
  for (size_t lane = 0; lane < 64; ++lane) {
    CAPTURE(lane);
    // The first close lies at 64 + lane. The next open sweeps all lanes as well.
    const std::string first(63 + lane, 'a');
    const std::string second(129, 'b');
    const std::string simple = "\"" + first + "\";\"" + second + "\"\n";
    // The opening quote is followed by a delimiter or a line break inside the field.
    const std::string leading_delimiter = "\"" + first + "\";\";" + second + "\"\r\n";
    const std::string leading_newline = "\"" + first + "\";\"\n" + second + "\"\n";
    const std::string escaped = "\"" + first + "\";\"" + second + "\"\"\"\n";
    // The last simple record also sweeps all 64 possible scalar-tail lengths.
    const std::string input = simple + leading_delimiter + leading_newline + escaped + simple;
    const std::vector<std::vector<std::string>> expected = {
        {first, second}, {first, ";" + second}, {first, "\n" + second}, {first, second + "\""}, {first, second}};

    void* parser = csv_parser_create_latin1_quoted_rows(';', 2);
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, offsets, 0));
    std::vector<std::vector<std::string>> actual;
    std::vector<uint8_t> flags;
    append_batch_rows(
        csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true),
        actual, &flags);
    csv_parser_destroy(parser);
    REQUIRE(actual == expected);
    REQUIRE(flags == expected_flags);
  }
}

TEST_CASE("prepared Latin-1 rows preserve every field at quoted record size and width limits") {
  std::string input;
  std::vector<std::vector<std::string>> expected;
  for (size_t count : {64, 65}) {
    for (size_t column = 1; column < count; ++column) {
      input += "\"\",";
    }
    input += "\"\"\n";
    expected.emplace_back(count);
  }
  for (size_t bytes : {65534, 65535, 65536}) {
    std::string field(bytes - 3, 'a');
    input += "\"" + field + "\"\n";
    expected.push_back({field});
  }
  input += "\"tail\"\n";
  expected.push_back({"tail"});

  void* parser = csv_parser_create_latin1_rows(',');
  REQUIRE(parser != nullptr);
  const uint32_t offsets[] = {0};
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, nullptr, 0, nullptr, 0, offsets, 0));
  std::vector<std::vector<std::string>> actual;
  append_batch_rows(
      csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true),
      actual);
  csv_parser_destroy(parser);
  REQUIRE(actual == expected);
}

TEST_CASE("fixed Latin-1 rows reject bad physical widths after early filter rejection") {
  const uint32_t projection[] = {0};
  const uint32_t filters[] = {1, 0, 0, 1}; // column 0 equals "keep"
  const uint32_t offsets[] = {0, 4};
  const uint8_t value[] = "keep";
  const std::string_view prefix = "drop,\"split,\n";

  for (const std::string_view tail : {"field\"", "field\",x,y\r\n"}) {
    void* parser = csv_parser_create_latin1_rows_with_fixed_columns(',', 3);
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_prepare(parser, true, projection, 1, filters, 1, value, 4, offsets, 1));
    void* partial =
        csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(prefix.data()), prefix.size(), false);
    REQUIRE(partial != nullptr);
    REQUIRE(csv_batch_row_count(partial) == 0);
    csv_batch_destroy(partial);
    REQUIRE(csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(tail.data()), tail.size(), true) ==
            nullptr);
    REQUIRE(std::string_view(csv_parser_last_error(parser)) ==
            (tail == "field\"" ? "fixed row column count mismatch at record 1, field 2"
                               : "fixed row column count mismatch at record 1, field 4"));
    csv_parser_destroy(parser);
  }
}

TEST_CASE("filtered quoted batches keep field boundaries after a rejected batch") {
  void* parser = csv_parser_create_latin1_quoted_rows(';', 30);
  REQUIRE(parser != nullptr);
  const uint8_t values[] = "02EX";
  const uint32_t offsets[] = {0, 2, 4};
  const uint32_t filters[] = {1, 5, 0, 1, 5, 19, 1, 1, 7, 2, 0, 0}; // Status equals 02 and state differs from EX.
  REQUIRE(csv_parser_prepare(parser, false, nullptr, 0, filters, 3, values, 4, offsets, 2));

  std::vector<std::string> matching;
  for (size_t column = 0; column < 30; ++column)
    matching.push_back("field " + std::to_string(column));
  matching[5] = "02";
  matching[14] = "embedded;separator\nand newline";
  matching[19] = "SP";
  matching[29].clear();

  const auto encode = [](const auto& fields, std::string_view terminator) {
    std::string record;
    for (const auto& field : fields) {
      if (!record.empty())
        record += ';';
      record += '"' + field + '"';
    }
    return record + std::string(terminator);
  };
  const auto write = [&](const std::string& input, bool final) {
    return csv_parser_write_prepared_batch(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), final);
  };

  auto rejected = matching;
  rejected[5] = "03";
  void* first = write(encode(rejected, "\n"), false);
  REQUIRE(first != nullptr);
  REQUIRE(csv_batch_row_count(first) == 0);
  csv_batch_destroy(first);

  SECTION("accepted rows expand both the SIMD blocks and the scalar tail") {
    auto foreign = matching;
    foreign[19] = "EX";
    const std::string input = encode(matching, "\r\n") + encode(foreign, "\n") + encode(matching, "\n");
    std::vector<std::vector<std::string>> rows;
    std::vector<uint8_t> flags;
    append_batch_rows(write(input, true), rows, &flags);
    REQUIRE(rows == std::vector{matching, matching});
  }

  SECTION("rejected rows still validate their physical width") {
    const size_t width = GENERATE(29, 31);
    rejected.resize(width);
    REQUIRE(write(encode(rejected, "\n"), true) == nullptr);
    const auto expected = "fixed row column count mismatch at record 2, field " + std::to_string(width);
    REQUIRE(std::string_view(csv_parser_last_error(parser)) == expected);
  }

  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI stops after definitive Boolean rejection but keeps CSV structure") {
  const std::string input = "drop,yes,\"quoted\nnewline\",ignored\nkeep,no,ok\n";
  const std::string values = "keepyesblocked";
  const uint32_t value_offsets[] = {0, 4, 7, 14};
  const uint32_t filters[] = {
      1, 0, 0,
      1, // column 0 equals "keep"
      1, 1, 1,
      1, // column 1 equals "yes"
      1, 2, 2,
      1, // column 2 equals "blocked"
      9, 1, 0,
      0, // not the previous result
      8, 2, 0,
      0, // any of column 1 and not column 2
      7, 2, 0,
      0, // all of column 0 and the any result
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, false, nullptr, 0, filters, 6,
      reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 3);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 1);
  REQUIRE(csv_batch_total_fields(batch) == 3);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), csv_batch_data_len(batch)) ==
          "keepnook");
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI keeps unknown Boolean predicates until a later field resolves them") {
  const std::string input = "drop,\"quoted\nnewline\",ok\n";
  const std::string values = "keepok";
  const uint32_t value_offsets[] = {0, 4, 6};
  const uint32_t filters[] = {
      1, 0, 0,
      1, // column 0 equals "keep"
      1, 2, 1,
      1, // column 2 equals "ok"
      8, 2, 0,
      0, // any of the previous results
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, false, nullptr, 0, filters, 3,
      reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 2);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 1);
  REQUIRE(csv_batch_total_fields(batch) == 3);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), csv_batch_data_len(batch)) ==
          "dropquoted\nnewlineok");
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI handles nested all-of programs with many leaves and missing fields") {
  std::vector<uint32_t> filters;
  filters.reserve(40 * 4 + 5 * 4);
  auto add_leaf = [&filters](uint32_t column) { filters.insert(filters.end(), {1, column, 0, 1}); };
  auto add_all = [&filters](uint32_t count) { filters.insert(filters.end(), {7, count, 0, 0}); };

  for (uint32_t index = 0; index < 32; ++index) {
    add_leaf(index == 31 ? 1 : 0);
  }
  add_all(8);
  add_all(8);
  add_all(8);
  add_all(8);
  add_all(4);
  const std::string values = "ok";
  const uint32_t value_offsets[] = {0, 2};

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  const std::string input = "ok\nok,ok\n";
  void* batch = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, false, nullptr, 0, filters.data(),
      filters.size() / 4, reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 1);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 1);
  REQUIRE(csv_batch_total_fields(batch) == 2);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), csv_batch_data_len(batch)) == "okok");
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI evaluates multiple filters on one column") {
  const std::string input = "alpha,1\nalpine,2\nalpha,3\n";
  const std::string values = "alalpha";
  const uint32_t value_offsets[] = {0, 2, 7};
  const uint32_t filters[] = {
      3, 0, 0, 1, 1, 0, 1, 1,
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_count_where_all(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true,
                                           filters, 2, reinterpret_cast<const uint8_t*>(values.data()), values.size(),
                                           value_offsets, 2) == 2);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI evaluates neq and noin filters") {
  const std::string input = "a,SP\nb,RJ\nc,MG\nd\n";
  const std::string values = "SPRJ";
  const uint32_t value_offsets[] = {0, 2, 4};
  const uint32_t filters[] = {
      5, 1, 0, 1, // neq "SP"
      6, 1, 1, 1, // noin {"RJ"}
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  const uint64_t rows = csv_parser_write_count_where_all(
      parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, filters, 2,
      reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 2);
  REQUIRE(rows == 1);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI evaluates nested Boolean filter programs") {
  const std::string input = "a,SP\nb,RJ\nc,MG\nd\n";
  const std::string values = "SPb";
  const uint32_t value_offsets[] = {0, 2, 3};
  const uint32_t any_filters[] = {
      1, 1, 0, 1, // column 1 equals "SP"
      3, 0, 1, 1, // column 0 starts with "b"
      8, 2, 0, 0, // any of the previous two results
  };
  const uint32_t not_any_filters[] = {
      1, 1, 0, 1, // column 1 equals "SP"
      3, 0, 1, 1, // column 0 starts with "b"
      8, 2, 0, 0, // any of the previous two results
      9, 1, 0, 0, // negate the any result
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_count_where_all(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true,
                                           any_filters, 3, reinterpret_cast<const uint8_t*>(values.data()),
                                           values.size(), value_offsets, 2) == 2);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  csv_parser_destroy(parser);

  parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_count_where_all(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true,
                                           not_any_filters, 4, reinterpret_cast<const uint8_t*>(values.data()),
                                           values.size(), value_offsets, 2) == 1);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  csv_parser_destroy(parser);

  parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  void* batch = csv_parser_write_projected_batch_where_all(
      parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true, false, nullptr, 0, any_filters, 3,
      reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets, 2);
  REQUIRE(batch != nullptr);
  REQUIRE(csv_batch_row_count(batch) == 2);
  REQUIRE(csv_batch_total_fields(batch) == 4);
  REQUIRE(std::string(reinterpret_cast<const char*>(csv_batch_data_ptr(batch)), csv_batch_data_len(batch)) == "aSPbRJ");
  csv_batch_destroy(batch);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI compiles one RE2 filter across chunks") {
  const std::string input = "alpha,SP\nalpine,RJ\nbeta,MG\ngamma,SP\n";
  const std::string pattern = "^(?:SP|RJ)$";
  const uint32_t value_offsets[] = {0, static_cast<uint32_t>(pattern.size())};
  const uint32_t filters[] = {4, 1, 0, 1};

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  uint64_t rows = 0;
  for (size_t offset = 0; offset < input.size(); offset += 3) {
    const size_t chunk_size = std::min<size_t>(3, input.size() - offset);
    rows += csv_parser_write_count_where_all(
        parser, reinterpret_cast<const uint8_t*>(input.data() + offset), chunk_size, false, filters, 1,
        reinterpret_cast<const uint8_t*>(pattern.data()), pattern.size(), value_offsets, 1);
  }
  rows += csv_parser_finish_count_where_all(parser, filters, 1, reinterpret_cast<const uint8_t*>(pattern.data()),
                                            pattern.size(), value_offsets, 1);

  REQUIRE(rows == 3);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI reports invalid RE2 syntax") {
  const std::string invalid = "(?=SP)";
  REQUIRE(std::string_view(csv_regex_validate(reinterpret_cast<const uint8_t*>(invalid.data()), invalid.size()))
              .find("invalid perl operator") != std::string_view::npos);

  const uint32_t value_offsets[] = {0, static_cast<uint32_t>(invalid.size())};
  const uint32_t filters[] = {4, 0, 0, 1};
  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters, 1,
                                           reinterpret_cast<const uint8_t*>(invalid.data()), invalid.size(),
                                           value_offsets, 1) == 0);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).find("invalid perl operator") != std::string_view::npos);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI caches each large IN filter") {
  const std::string input = "alpha,SP\nalpha,RJ\nbeta,SP\n";
  const std::string_view needles[] = {
      "alpha", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "SP", "s1", "s2", "s3", "s4", "s5", "s6", "s7",
  };
  std::string values;
  std::vector<uint32_t> value_offsets{0};
  for (const auto needle : needles) {
    values.append(needle);
    value_offsets.push_back(static_cast<uint32_t>(values.size()));
  }
  const uint32_t filters[] = {
      2, 0, 0, 8, 2, 1, 8, 8,
  };

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  uint64_t rows = 0;
  for (size_t offset = 0; offset < input.size(); offset += 3) {
    const size_t chunk_size = std::min<size_t>(3, input.size() - offset);
    rows += csv_parser_write_count_where_all(
        parser, reinterpret_cast<const uint8_t*>(input.data() + offset), chunk_size, false, filters, 2,
        reinterpret_cast<const uint8_t*>(values.data()), values.size(), value_offsets.data(), std::size(needles));
  }
  rows += csv_parser_finish_count_where_all(parser, filters, 2, reinterpret_cast<const uint8_t*>(values.data()),
                                            values.size(), value_offsets.data(), std::size(needles));
  REQUIRE(rows == 1);
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI accepts an empty IN filter") {
  const std::string input = "a\nb\n";
  const uint32_t value_offsets[] = {0};
  const uint32_t filters[] = {2, 0, 0, 0};

  void* parser = csv_parser_create(0, ',');
  REQUIRE(parser != nullptr);
  REQUIRE(csv_parser_write_count_where_all(parser, reinterpret_cast<const uint8_t*>(input.data()), input.size(), true,
                                           filters, 1, nullptr, 0, value_offsets, 0) == 0);
  REQUIRE(std::string_view(csv_parser_last_error(parser)).empty());
  csv_parser_destroy(parser);
}

TEST_CASE("native C ABI validates AND filter descriptors") {
  const uint8_t value[] = {'a'};
  const uint32_t offsets[] = {0, 1};

  SECTION("kind") {
    const uint32_t filters[] = {0, 0, 0, 1};
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters, 1, value, 1, offsets, 1) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("kind") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("descriptor range") {
    const uint32_t filters[] = {2, 0, 1, 1};
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters, 1, value, 1, offsets, 1) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("range") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("offset coverage") {
    const uint32_t filters[] = {1, 0, 0, 1};
    const uint32_t short_offsets[] = {0, 0};
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters, 1, value, 1, short_offsets, 1) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("cover") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("filter program length") {
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, nullptr, 4097, value, 1, offsets, 1) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("4096") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("leaf filter count") {
    std::vector<uint32_t> filters(2025 * 4);
    std::vector<uint32_t> value_offsets(2026, 0);
    for (uint32_t index = 0; index < 2025; ++index) {
      const size_t descriptor = static_cast<size_t>(index) * 4;
      filters[descriptor] = 1;
      filters[descriptor + 1] = 0;
      filters[descriptor + 2] = index;
      filters[descriptor + 3] = 1;
    }
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters.data(), 2025, nullptr, 0,
                                             value_offsets.data(), 2025) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("2024") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("Boolean operand stack") {
    const uint32_t filters[] = {8, 2, 0, 0};
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters, 1, nullptr, 0, offsets, 0) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("Boolean") != std::string_view::npos);
    csv_parser_destroy(parser);
  }

  SECTION("Boolean final stack") {
    const uint32_t filters[] = {
        1, 0, 0, 1, 1, 0, 0, 1, 9, 1, 0, 0,
    };
    void* parser = csv_parser_create(0, ',');
    REQUIRE(parser != nullptr);
    REQUIRE(csv_parser_write_count_where_all(parser, nullptr, 0, true, filters, 3, value, 1, offsets, 1) == 0);
    REQUIRE(std::string_view(csv_parser_last_error(parser)).find("one result") != std::string_view::npos);
    csv_parser_destroy(parser);
  }
}

TEST_CASE("native C ABI fuzzes deterministic byte streams across parser modes") {
  for (uint32_t seed = 1; seed <= 50; ++seed) {
    const std::string input = make_fuzz_bytes(seed);
    fuzz_batch_mode(input, false);
    fuzz_batch_mode(input, true);
    fuzz_fixed_mode(input);
    fuzz_count_mode(input);
  }
}
