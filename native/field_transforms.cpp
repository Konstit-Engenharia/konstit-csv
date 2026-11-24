#include "field_transforms.hpp"
#include "field_copy.hpp"
#include "regex.hpp"
#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <iterator>
#include <limits>
#include <mutex>
#include <uni_algo/case.h>
#include <uni_algo/conv.h>
#include <uni_algo/norm.h>
#include <uni_algo/prop.h>
#include <uni_algo/ranges_conv.h>
#include <uni_algo/version.h>

namespace csv_native {
struct latin1_cleanup_table {
  struct entry {
    char first = 0;
    char second = 0;
    uint8_t size = 0;
  };
  std::array<entry, 256> entries;
};

namespace {
static_assert(una::version::unicode == una::version::unicode_v{15, 1, 0});
struct interval {
  char32_t first, last;
};
constexpr interval diacritics[] = {
#include "diacritic_ranges.inc"
};

constexpr bool is_ascii_diacritic(char32_t cp) { return cp == '^' || cp == '`'; }
constexpr bool is_ascii_digit(char byte) { return byte >= '0' && byte <= '9'; }

std::string_view trim_ascii_whitespace(std::string_view field) {
  while (!field.empty() && ascii_whitespace(field.front()))
    field.remove_prefix(1);
  while (!field.empty() && ascii_whitespace(field.back()))
    field.remove_suffix(1);
  return field;
}

void write_ascii_upper(char* out, std::string_view field) noexcept {
  for (size_t i = 0; i < field.size(); ++i)
    out[i] = field[i] >= 'a' && field[i] <= 'z' ? field[i] - ('a' - 'A') : field[i];
}

bool is_diacritic(char32_t cp) {
  if (cp < 0x80)
    return is_ascii_diacritic(cp);
  const auto it = std::lower_bound(std::begin(diacritics), std::end(diacritics), cp,
                                   [](interval range, char32_t c) { return range.last < c; });
  return it != std::end(diacritics) && it->first <= cp;
}

unsigned combining_class(char32_t cp) { return una::codepoint::prop_norm{cp}.Canonical_Combining_Class(); }

std::string remove_diacritics(std::string_view source) {
  // Work with canonical mappings per scalar: the stream-safe normalizer inserts U+034F
  // into long combining sequences, which would introduce a character absent from the field.
  std::u32string retained;
  for (char32_t cp : una::views::utf8(source)) {
    if (una::codepoint::prop_norm{cp}.NFD_Quick_Check_Yes()) {
      if (!is_diacritic(cp))
        retained.push_back(cp);
    } else {
      for (char32_t part : una::codepoint::to_decompose_u32(cp)) {
        if (!is_diacritic(part))
          retained.push_back(part);
      }
    }
  }
  // Restore canonical order within each run of non-starters, including runs joined by removal.
  for (auto first = retained.begin(); first != retained.end();) {
    if (combining_class(*first) == 0) {
      ++first;
      continue;
    }
    const auto end = std::find_if(first + 1, retained.end(), [](char32_t cp) { return combining_class(cp) == 0; });
    std::stable_sort(first, end, [](char32_t a, char32_t b) { return combining_class(a) < combining_class(b); });
    first = end;
  }
  size_t written = 0, starter = std::string::npos;
  unsigned previous_class = 0;
  for (char32_t cp : retained) {
    const auto cc = combining_class(cp);
    if (starter != std::string::npos && (previous_class == 0 || previous_class < cc)) {
      const auto composed = una::codepoint::to_compose(retained[starter], cp);
      if (composed != una::codepoint::replacement_char) {
        retained[starter] = composed;
        continue;
      }
    }
    if (cc == 0)
      starter = written;
    retained[written++] = cp;
    previous_class = cc;
  }
  retained.resize(written);
  return una::utf32to8(retained);
}

std::string_view trim(std::string_view field) {
  auto view = una::views::utf8(field);
  auto first = view.begin();
  auto last = view.end();
  while (first != last && una::codepoint::is_whitespace(*first))
    ++first;
  while (first != last) {
    auto prev = last;
    --prev;
    if (!una::codepoint::is_whitespace(*prev))
      break;
    last = prev;
  }
  return {first.begin(), last.begin()};
}

enum class latin1_case { unchanged, upper, lower };
enum class latin1_unaccent { unchanged, before_case, after_case };

const latin1_cleanup_table* latin1_table(latin1_case casing, latin1_unaccent unaccent) {
  struct cached_table {
    std::once_flag once;
    std::optional<latin1_cleanup_table> mapping;
  };
  static std::array<std::array<cached_table, 3>, 3> tables;
  auto& table = tables[static_cast<size_t>(casing)][static_cast<size_t>(unaccent)];
  std::call_once(table.once, [&] {
    auto& entries = table.mapping.emplace().entries;
    for (size_t byte = 0; byte < entries.size(); ++byte) {
      const char32_t cp = static_cast<char32_t>(byte);
      std::string value = una::utf32to8(std::u32string_view(&cp, 1));
      if (unaccent == latin1_unaccent::before_case)
        value = remove_diacritics(value);
      if (casing == latin1_case::upper)
        value = una::cases::to_uppercase_utf8(value);
      if (casing == latin1_case::lower)
        value = una::cases::to_lowercase_utf8(value);
      if (unaccent == latin1_unaccent::after_case)
        value = remove_diacritics(value);
      if (value.size() > 2) {
        table.mapping.reset();
        return;
      }
      entries[byte] = {value.empty() ? '\0' : value[0], value.size() < 2 ? '\0' : value[1],
                       static_cast<uint8_t>(value.size())};
    }
  });
  return table.mapping ? &*table.mapping : nullptr;
}

unsigned date_number(std::string_view digits) {
  unsigned value = 0;
  const char* end = digits.data() + digits.size();
  const auto parsed = std::from_chars(digits.data(), end, value);
  return parsed.ec == std::errc{} && parsed.ptr == end ? value : 0;
}

std::string format_date(std::string_view field, const field_transform& step) {
  std::string_view year, month, day;
  if (field.size() == 8) {
    year = field.substr(0, 4);
    month = field.substr(4, 2);
    day = field.substr(6, 2);
  } else if (field.size() == 10 && field[4] == '-' && field[7] == '-') {
    year = field.substr(0, 4);
    month = field.substr(5, 2);
    day = field.substr(8, 2);
  } else if (field.size() == 10 && (field[2] == '-' || field[2] == '/') && field[5] == field[2]) {
    day = field.substr(0, 2);
    month = field.substr(3, 2);
    year = field.substr(6, 4);
  } else {
    return step.default_value.value_or("");
  }

  const auto y = date_number(year);
  const std::chrono::year_month_day date{std::chrono::year{static_cast<int>(y)}, std::chrono::month{date_number(month)},
                                         std::chrono::day{date_number(day)}};
  if (y == 0 || !date.ok())
    return step.default_value.value_or("");
  if (step.kind != transform_kind::date_ymd)
    std::swap(year, day);
  const char separator = step.kind == transform_kind::date_dmy_slash ? '/' : '-';
  return std::string(year).append(1, separator).append(month).append(1, separator).append(day);
}
} // namespace

bool is_ascii_without_diacritics(std::string_view text) {
  uint8_t special = 0;
  for (unsigned char byte : text)
    special |= (byte >> 7) | is_ascii_diacritic(byte);
  return special == 0;
}

bool field_transforms::add(uint32_t column, uint32_t kind, std::optional<std::string_view> default_value) {
  if (kind > static_cast<uint32_t>(transform_kind::replace_regex))
    return false;
  if (column >= columns_.size())
    columns_.resize(static_cast<size_t>(column) + 1);
  auto& chain = columns_[column];
  const auto operation = static_cast<transform_kind>(kind);
  chain.view_only = chain.view_only && (operation == transform_kind::trim || operation == transform_kind::lookup);
  switch (operation) {
  case transform_kind::trim:
    chain.trim_ascii = true;
    break;
  case transform_kind::upper:
  case transform_kind::lower:
    chain.ascii_case = operation;
    break;
  case transform_kind::remove_diacritics:
    break;
  default:
    chain.ascii_cleanup = false;
    only_ascii_cleanup_ = false;
  }
  chain.steps.push_back({operation, {}, {}, {}, std::optional<std::string>{default_value}});
  chain.trim_upper_lookup = operation == transform_kind::lookup && chain.steps.size() == 3 &&
                            chain.steps[0].kind == transform_kind::trim && chain.steps[1].kind == transform_kind::upper;
  return true;
}

bool field_transforms::add_pair(uint32_t column, std::string_view key, std::string_view value, std::string& error) {
  if (column >= columns_.size() || columns_[column].steps.empty())
    return false;
  auto& step = columns_[column].steps.back();
  if (step.kind == transform_kind::lookup) {
    step.values.emplace(key, value);
    return true;
  }
  if (step.kind == transform_kind::replace_regex) {
    if (step.regex)
      return false;
    auto pattern = regexes_.find(key);
    if (pattern == regexes_.end()) {
      auto compiled = compile_regex(key, true, error);
      if (!compiled)
        return false;
      pattern = regexes_.emplace(key, compiled_pattern{std::move(compiled), {}}).first;
    }
    auto& compiled = pattern->second;
    auto replacement = compiled.replacements.find(value);
    if (replacement == compiled.replacements.end())
      replacement = compiled.replacements.try_emplace(std::string(value), *compiled.expression, value).first;
    step.regex = &replacement->second;
    return true;
  }
  if (step.kind != transform_kind::replace_literal || key.empty() || !step.search.empty())
    return false;
  step.search = key;
  step.replacement = value;
  return true;
}

void field_transforms::prepare_ascii_cleanup() {
  uniform_ascii_columns_ = 0;
  if (!only_ascii_cleanup_ || columns_.empty())
    return;
  const auto& first = columns_.front();
  uniform_ascii_cleanup_ = {first.trim_ascii, first.ascii_case};
  for (const auto& chain : columns_) {
    if (chain.trim_ascii != first.trim_ascii || chain.ascii_case != first.ascii_case)
      break;
    ++uniform_ascii_columns_;
  }
  // Unbound columns are identities, so a uniform identity prefix also covers them.
  if (uniform_ascii_columns_ == columns_.size() && !first.trim_ascii && !first.ascii_case.has_value())
    uniform_ascii_columns_ = std::numeric_limits<size_t>::max();
}

void field_transforms::prepare_latin1_cleanup() {
  using deletion = regex_replacement::deletion;
  only_latin1_span_transforms_ = true;
  for (auto& chain : columns_) {
    if (chain.steps.empty())
      continue;
    if (!chain.ascii_cleanup) {
      const auto* regex = chain.steps.front().regex;
      const auto kind = regex ? regex->deletion_kind() : deletion::none;
      if (chain.steps.size() == 1) {
        chain.latin1_deletion = kind;
      } else if (chain.steps.size() == 2 && kind == deletion::non_digits) {
        const auto& map = chain.steps.back();
        if (map.kind == transform_kind::lookup && !map.default_value && map.values.size() == 1) {
          const auto replacement = map.values.find(std::string_view{});
          if (replacement != map.values.end() &&
              is_ascii(reinterpret_cast<const uint8_t*>(replacement->second.data()), replacement->second.size())) {
            chain.latin1_deletion = kind;
            chain.empty_digit_replacement = replacement->second;
          }
        }
      }
      only_latin1_span_transforms_ = only_latin1_span_transforms_ && chain.latin1_deletion != deletion::none;
      continue;
    }
    auto casing = latin1_case::unchanged;
    auto unaccent = latin1_unaccent::unchanged;
    bool eligible = true;
    // A single case conversion and unaccent can be composed per byte. The last trim
    // determines whether deleted diacritics can expose whitespace at the edges.
    for (const auto& step : chain.steps) {
      if (step.kind == transform_kind::trim) {
        chain.latin1_trim_after_unaccent = unaccent != latin1_unaccent::unchanged;
      } else if (step.kind == transform_kind::remove_diacritics && unaccent == latin1_unaccent::unchanged) {
        unaccent = casing == latin1_case::unchanged ? latin1_unaccent::before_case : latin1_unaccent::after_case;
      } else if ((step.kind == transform_kind::upper || step.kind == transform_kind::lower) &&
                 casing == latin1_case::unchanged) {
        casing = step.kind == transform_kind::upper ? latin1_case::upper : latin1_case::lower;
      } else {
        eligible = false;
        break;
      }
    }
    if (eligible) {
      chain.latin1_trim_only = casing == latin1_case::unchanged && unaccent == latin1_unaccent::unchanged;
      if (!chain.latin1_trim_only)
        chain.latin1_table = latin1_table(casing, unaccent);
    }
  }
}

std::vector<uint32_t> field_transforms::bound_columns(size_t limit) const {
  std::vector<uint32_t> bound;
  for (size_t i = 0; i < std::min(limit, columns_.size()); ++i) {
    if (!columns_[i].steps.empty())
      bound.push_back(static_cast<uint32_t>(i));
  }
  return bound;
}

void field_transforms::append_latin1_cleanup(std::string& destination, size_t column, std::string_view field) const {
  const auto& chain = columns_[column];
  if (!chain.latin1_trim_only && is_ascii_without_diacritics(field))
    return append_ascii(destination, column, field);
  if (chain.trim_ascii) {
    // A trim after unaccent also sees whitespace exposed by deleted diacritics.
    const auto removable = [&](unsigned char byte) {
      return ascii_whitespace(static_cast<char>(byte)) || byte == 0x85 || byte == 0xA0 ||
             (chain.latin1_trim_after_unaccent && chain.latin1_table->entries[byte].size == 0);
    };
    while (!field.empty() && removable(field.front()))
      field.remove_prefix(1);
    while (!field.empty() && removable(field.back()))
      field.remove_suffix(1);
  }
  if (field.empty())
    return;
  if (chain.latin1_trim_only)
    return append_latin1(destination, reinterpret_cast<const uint8_t*>(field.data()), field.size());

  const auto& entries = chain.latin1_table->entries;
  const size_t start = destination.size();
  destination.resize_and_overwrite(start + field.size() * 2, [&](char* data, size_t) noexcept {
    char* const output = data + start;
    size_t written = 0;
    for (unsigned char byte : field) {
      const auto& entry = entries[byte];
      output[written] = entry.first;
      output[written + 1] = entry.second;
      written += entry.size;
    }
    return start + written;
  });
}

field_transforms::latin1_span field_transforms::classify_latin1_span(size_t column, std::string_view field) const {
  if (field.empty())
    return latin1_span::unchanged;
  const auto& chain = columns_[column];
  if (chain.trim_ascii && (ascii_whitespace(field.front()) || ascii_whitespace(field.back())))
    return latin1_span::repack;
  // Classify the field once. Already-normalized bytes can stay in the bulk row copy.
  constexpr uint8_t lowercase = 1, uppercase = 2, special = 4;
  static constexpr auto byte_flags = [] {
    std::array<uint8_t, 256> flags{};
    for (size_t i = 0; i < flags.size(); ++i) {
      if (i >= 128 || is_ascii_diacritic(i))
        flags[i] = special;
      else if (i >= 'a' && i <= 'z')
        flags[i] = lowercase;
      else if (i >= 'A' && i <= 'Z')
        flags[i] = uppercase;
    }
    return flags;
  }();
  uint8_t present = 0;
  for (unsigned char byte : field)
    present |= byte_flags[byte];
  if (present & special)
    return latin1_span::repack;
  if ((chain.ascii_case == transform_kind::upper && (present & lowercase)) ||
      (chain.ascii_case == transform_kind::lower && (present & uppercase)))
    return latin1_span::change_case;
  return latin1_span::unchanged;
}

bool field_transforms::can_keep_latin1_digit_span(size_t column, std::string_view field) const {
  const auto& chain = columns_[column];
  if (chain.latin1_deletion == regex_replacement::deletion::leading_zeros)
    return !field.starts_with('0');
  if (field.empty())
    return chain.empty_digit_replacement.empty();
  return std::all_of(field.begin(), field.end(), is_ascii_digit);
}

void field_transforms::append_latin1_digits(std::string& destination, size_t column, std::string_view field) const {
  const auto& chain = columns_[column];
  if (chain.latin1_deletion == regex_replacement::deletion::leading_zeros) {
    field.remove_prefix(std::min(field.find_first_not_of('0'), field.size()));
    destination.append(field);
    return;
  }
  const auto fallback = chain.empty_digit_replacement;
  const size_t start = destination.size();
  destination.resize_and_overwrite(start + std::max(field.size(), fallback.size()), [&](char* data, size_t) noexcept {
    char* const output = data + start;
    size_t written = 0;
    for (char byte : field) {
      output[written] = byte;
      written += is_ascii_digit(byte);
    }
    if (written != 0)
      return start + written;
    copy_field_bytes(output, fallback.data(), fallback.size());
    return start + fallback.size();
  });
}

size_t field_transforms::write_ascii(char* out, size_t column, std::string_view field) const {
  if (field.empty())
    return 0;
  if (column < columns_.size()) {
    const auto& chain = columns_[column];
    if (chain.trim_ascii)
      field = trim_ascii_whitespace(field);
    if (chain.ascii_case == transform_kind::upper) {
      write_ascii_upper(out, field);
      return field.size();
    }
    if (chain.ascii_case == transform_kind::lower) {
      for (size_t i = 0; i < field.size(); ++i)
        out[i] = field[i] >= 'A' && field[i] <= 'Z' ? field[i] + ('a' - 'A') : field[i];
      return field.size();
    }
  }
  copy_field_bytes(out, field.data(), field.size());
  return field.size();
}

void field_transforms::append_ascii(std::string& destination, size_t column, std::string_view field) const {
  const size_t start = destination.size();
  destination.resize_and_overwrite(start + field.size(), [&](char* data, size_t) noexcept {
    return start + write_ascii(data + start, column, field);
  });
}

namespace {
const std::string* lookup_replacement(const field_transform& step, std::string_view field) {
  if (const auto entry = step.values.find(field); entry != step.values.end())
    return &entry->second;
  return step.default_value ? &*step.default_value : nullptr;
}

void append_ascii_trim_upper_lookup(std::string& destination, const field_transform& step, std::string_view field) {
  field = trim_ascii_whitespace(field);
  std::array<char, 256> short_key;
  std::string long_key;
  std::string_view key;
  if (field.size() <= short_key.size()) {
    write_ascii_upper(short_key.data(), field);
    key = {short_key.data(), field.size()};
  } else {
    long_key.resize_and_overwrite(field.size(), [&](char* out, size_t) noexcept {
      write_ascii_upper(out, field);
      return field.size();
    });
    key = long_key;
  }
  if (const auto* replacement = lookup_replacement(step, key))
    key = *replacement;
  destination.append(key);
}
} // namespace

bool field_transforms::append(std::string& destination, size_t column, std::string_view field,
                              bool known_ascii_without_diacritics) const {
  if (!has_steps(column)) {
    destination.append(field);
    return true;
  }
  const auto& chain = columns_[column];
  if (chain.ascii_cleanup && (known_ascii_without_diacritics || is_ascii_without_diacritics(field))) {
    append_ascii(destination, column, field);
    return true;
  }
  if (chain.view_only) {
    for (const auto& step : chain.steps) {
      if (step.kind == transform_kind::trim)
        field = trim(field);
      else if (const auto* replacement = lookup_replacement(step, field))
        field = *replacement;
    }
    destination.append(field);
    return true;
  }
  if (chain.trim_upper_lookup &&
      (known_ascii_without_diacritics || is_ascii(reinterpret_cast<const uint8_t*>(field.data()), field.size()))) {
    append_ascii_trim_upper_lookup(destination, chain.steps.back(), field);
    return true;
  }

  std::string value{field};
  for (const auto& step : chain.steps) {
    switch (step.kind) {
    case transform_kind::trim:
      value = trim(value);
      break;
    case transform_kind::upper:
      value = una::cases::to_uppercase_utf8(value);
      break;
    case transform_kind::lower:
      value = una::cases::to_lowercase_utf8(value);
      break;
    case transform_kind::remove_diacritics:
      if (!is_ascii_without_diacritics(value))
        value = remove_diacritics(value);
      break;
    case transform_kind::lookup:
      if (const auto* replacement = lookup_replacement(step, value))
        value = *replacement;
      break;
    case transform_kind::date_ymd:
    case transform_kind::date_dmy:
    case transform_kind::date_dmy_slash:
      value = format_date(value, step);
      break;
    case transform_kind::replace_regex:
      if (!step.regex)
        return false;
      step.regex->apply(value);
      break;
    case transform_kind::replace_literal: {
      if (step.search.empty())
        return false;
      size_t match = value.find(step.search);
      if (match == std::string::npos)
        break;
      std::string replaced;
      size_t start = 0;
      do {
        replaced.append(value, start, match - start);
        replaced.append(step.replacement);
        start = match + step.search.size();
        match = value.find(step.search, start);
      } while (match != std::string::npos);
      replaced.append(value, start);
      value = std::move(replaced);
      break;
    }
    }
  }
  destination.append(value);
  return true;
}
} // namespace csv_native
