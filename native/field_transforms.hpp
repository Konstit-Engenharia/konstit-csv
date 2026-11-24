#pragma once

#include "regex_replacement.hpp"
#include <ankerl/unordered_dense.h>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <re2/re2.h>
#include <string>
#include <string_view>
#include <vector>

namespace csv_native {
inline bool is_ascii(const uint8_t* data, size_t len) {
  uint8_t combined = 0;
  for (size_t i = 0; i < len; ++i) {
    combined |= data[i];
  }
  return combined < 0x80;
}

bool is_ascii_without_diacritics(std::string_view text);
constexpr bool ascii_whitespace(char c) { return c == ' ' || (c >= '\t' && c <= '\r'); }
void append_latin1(std::string& out, const uint8_t* data, size_t len);
struct latin1_cleanup_table;

enum class transform_kind : uint32_t {
  trim,
  upper,
  lower,
  remove_diacritics,
  replace_literal,
  lookup,
  date_ymd,
  date_dmy,
  date_dmy_slash,
  replace_regex
};

struct field_transform {
  struct lookup_hash : ankerl::unordered_dense::hash<std::string_view> {
    using is_transparent = void;
  };

  transform_kind kind;
  std::string search;
  std::string replacement;
  ankerl::unordered_dense::map<std::string, std::string, lookup_hash, std::equal_to<>> values;
  std::optional<std::string> default_value;
  const regex_replacement* regex = nullptr;
};

class field_transforms {
public:
  struct ascii_cleanup {
    bool trim = false;
    std::optional<transform_kind> casing;
  };

  bool empty() const { return columns_.empty(); }
  bool add(uint32_t column, uint32_t kind, std::optional<std::string_view> default_value);
  bool add_pair(uint32_t column, std::string_view key, std::string_view value, std::string& error);
  void prepare_ascii_cleanup();
  void prepare_latin1_cleanup();
  const ascii_cleanup* uniform_ascii_cleanup(size_t field_count) const {
    return field_count <= uniform_ascii_columns_ ? &uniform_ascii_cleanup_ : nullptr;
  }
  bool append(std::string& destination, size_t column, std::string_view field,
              bool known_ascii_without_diacritics = false) const;
  bool has_steps(size_t column) const { return column < columns_.size() && !columns_[column].steps.empty(); }
  bool has_latin1_cleanup(size_t column) const {
    return column < columns_.size() && (columns_[column].latin1_trim_only || columns_[column].latin1_table);
  }
  // The column must have a prepared Latin-1 cleanup plan.
  void append_latin1_cleanup(std::string& destination, size_t column, std::string_view field) const;
  bool only_ascii_cleanup() const { return only_ascii_cleanup_; }
  bool only_latin1_span_transforms() const { return only_ascii_cleanup_ || only_latin1_span_transforms_; }
  std::vector<uint32_t> bound_columns(size_t limit) const;
  enum class latin1_span { unchanged, change_case, repack };
  latin1_span classify_latin1_span(size_t column, std::string_view field) const;
  bool has_latin1_digit_removal(size_t column) const {
    return columns_[column].latin1_deletion != regex_replacement::deletion::none;
  }
  bool can_keep_latin1_digit_span(size_t column, std::string_view field) const;
  void append_latin1_digits(std::string& destination, size_t column, std::string_view field) const;
  // The caller checks that the field is ASCII without diacritics and reserves its original width.
  size_t write_ascii(char* out, size_t column, std::string_view field) const;

private:
  void append_ascii(std::string& destination, size_t column, std::string_view field) const;
  struct column_chain {
    std::vector<field_transform> steps;
    // On ASCII without diacritics, only trimming and the last case conversion affect the output.
    bool ascii_cleanup = true;
    bool trim_ascii = false;
    bool view_only = true;
    bool trim_upper_lookup = false;
    std::optional<transform_kind> ascii_case;
    const latin1_cleanup_table* latin1_table = nullptr;
    regex_replacement::deletion latin1_deletion = regex_replacement::deletion::none;
    std::string_view empty_digit_replacement;
    bool latin1_trim_only = false;
    bool latin1_trim_after_unaccent = false;
  };
  std::vector<column_chain> columns_;
  struct compiled_pattern {
    std::unique_ptr<re2::RE2> expression;
    std::map<std::string, regex_replacement, std::less<>> replacements;
  };
  // Steps borrow prepared replacements across columns, batches and stream resets.
  std::map<std::string, compiled_pattern, std::less<>> regexes_;
  bool only_ascii_cleanup_ = true;
  bool only_latin1_span_transforms_ = false;
  ascii_cleanup uniform_ascii_cleanup_;
  size_t uniform_ascii_columns_ = 0;
};
} // namespace csv_native
