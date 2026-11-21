#include <hwy/highway.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>

namespace {
namespace hn = hwy::HWY_NAMESPACE;
constexpr size_t row_limit = 128;
constexpr auto candidates = std::to_array<uint8_t>({',', '\t', ';', '|', ':', '^', '~', '@'});
struct DelimiterScore {
  size_t row_start = 0;
  uint32_t rows = 0;
  uint32_t separators = 0;
  uint32_t stable = 0;
  uint32_t quoted_fields = 0;
  uint32_t complete_quoted_fields = 0;
  bool saw_separator = false;
  bool quoted = false;
  bool escaped_quote = false;

  bool needs_scoring(bool saw_any_separator) const {
    // Once the width is disqualified, the only remaining evidence is whether
    // any candidate saw a separator in a completed record.
    return rows < row_limit && (rows == 0 || stable != 0 || !saw_any_separator);
  }

  void finish() {
    if (rows == 0)
      stable = separators;
    else if (stable != separators)
      stable = 0;
    ++rows;
    saw_separator |= separators != 0;
    complete_quoted_fields += quoted_fields;
    separators = 0;
    quoted_fields = 0;
  }

  void scan(const uint8_t* bytes, size_t size, bool eof, size_t offset, uint8_t delimiter, uint64_t events) {
    while (events != 0) {
      const size_t i = offset + std::countr_zero(events);
      events &= events - 1;
      const uint8_t byte = bytes[i];
      if (byte == '"') {
        if (escaped_quote) {
          escaped_quote = false;
        } else if (quoted) {
          if (i + 1 == size) {
            quoted_fields += eof;
            quoted = false;
          } else if (const uint8_t next = bytes[i + 1]; next == '"') {
            escaped_quote = true;
          } else {
            quoted_fields += next == delimiter || next == '\n' || next == '\r';
            quoted = false;
          }
        } else if (i == row_start || bytes[i - 1] == delimiter) {
          quoted = true;
        }
      } else if (!quoted) {
        if (byte == delimiter) {
          ++separators;
        } else {
          if (i > row_start)
            finish();
          row_start = i + 1;
          if (rows == row_limit)
            break;
        }
      }
    }
  }
};

enum Encoding : uint32_t { utf8, latin1, windows1252, contains_nul };
} // namespace

// Output holds stable counts, then valid quoted-field counts, then the largest
// complete row count and an indicator for a separator in any complete row.
extern "C" __attribute__((visibility("default"))) HWY_ATTR uint32_t csv_probe_format_v3(const uint8_t* bytes,
                                                                                        uint32_t size, bool eof,
                                                                                        bool infer_encoding,
                                                                                        uint32_t* output) {
  const hn::CappedTag<uint8_t, 32> d;
  const size_t width = hn::Lanes(d);
  std::array<DelimiterScore, candidates.size()> scores{};
  bool score_delimiters = output != nullptr;
  bool saw_separator = false;
  bool valid_utf8 = true;
  bool has_c1 = false;
  uint64_t carry = 0;

  for (size_t offset = 0; offset < size; offset += width) {
    const size_t n = std::min(width, size - offset);
    const uint64_t active = (uint64_t{1} << n) - 1;
    const auto v = n == width ? hn::LoadU(d, bytes + offset) : hn::LoadN(d, bytes + offset, n);
    const auto eq = [&](uint8_t b) HWY_ATTR { return hn::Eq(v, hn::Set(d, b)); };
    const auto ge = [&](uint8_t b) HWY_ATTR { return hn::Ge(v, hn::Set(d, b)); };
    const auto bits = [&](auto mask) HWY_ATTR { return hn::BitsFromMask(d, mask) & active; };

    if (infer_encoding) {
      if (bits(eq(0)) != 0)
        return contains_nul;
      if (bits(ge(0x80)) != 0 || carry != 0) {
        has_c1 |= bits(hn::And(ge(0x80), hn::Not(ge(0xa0)))) != 0;
        if (valid_utf8) {
          // A two-, three- or four-byte lead requires continuations in the next
          // one, two or three lanes. Carry those expectations across vectors.
          const auto expected = carry | (bits(ge(0xc0)) << 1) | (bits(ge(0xe0)) << 2) | (bits(ge(0xf0)) << 3);
          const auto actual = bits(hn::And(ge(0x80), hn::Not(ge(0xc0))));
          carry = expected >> n;
          valid_utf8 = (expected & active) == actual && bits(hn::Or(hn::Or(eq(0xc0), eq(0xc1)), ge(0xf5))) == 0;
          // Four lead values restrict the second byte to exclude overlong
          // forms, surrogate code points and values above U+10FFFF.
          auto special = bits(hn::Or(hn::Or(eq(0xe0), eq(0xed)), hn::Or(eq(0xf0), eq(0xf4))));
          while (valid_utf8 && special != 0) {
            const size_t i = offset + std::countr_zero(special);
            special &= special - 1;
            if (i + 1 == size)
              break;
            const auto lead = bytes[i], next = bytes[i + 1];
            valid_utf8 = !(lead == 0xe0 && next < 0xa0) && !(lead == 0xed && next >= 0xa0) &&
                         !(lead == 0xf0 && next < 0x90) && !(lead == 0xf4 && next >= 0x90);
          }
        }
      }
    }

    if (!score_delimiters) {
      if (!infer_encoding)
        break;
      continue;
    }
    const auto structural = bits(hn::Or(eq('"'), hn::Or(eq('\n'), eq('\r'))));
    score_delimiters = false;
    for (size_t i = 0; i < candidates.size(); ++i) {
      auto& score = scores[i];
      if (!score.needs_scoring(saw_separator))
        continue;
      score.scan(bytes, size, eof, offset, candidates[i], structural | bits(eq(candidates[i])));
      saw_separator |= score.saw_separator;
      score_delimiters |= score.needs_scoring(saw_separator);
    }
  }
  if (output != nullptr) {
    uint32_t complete_rows = 0;
    for (size_t i = 0; i < candidates.size(); ++i) {
      auto& score = scores[i];
      if (eof && !score.quoted && score.row_start < size && score.needs_scoring(saw_separator))
        score.finish();
      output[i] = score.stable;
      output[i + candidates.size()] = score.complete_quoted_fields;
      complete_rows = std::max(complete_rows, score.rows);
      saw_separator |= score.saw_separator;
    }
    output[2 * candidates.size()] = complete_rows;
    output[2 * candidates.size() + 1] = saw_separator;
  }
  if (valid_utf8 && (!eof || carry == 0))
    return utf8;
  return has_c1 ? windows1252 : latin1;
}

// Compatibility for callers that only read stable counts and the complete row count.
extern "C" __attribute__((visibility("default"))) uint32_t csv_probe_format_v2(const uint8_t* bytes, uint32_t size,
                                                                               bool eof, bool infer_encoding,
                                                                               uint32_t* output) {
  if (output == nullptr)
    return csv_probe_format_v3(bytes, size, eof, infer_encoding, nullptr);
  std::array<uint32_t, 2 * candidates.size() + 2> scores{};
  const uint32_t encoding = csv_probe_format_v3(bytes, size, eof, infer_encoding, scores.data());
  std::copy_n(scores.begin(), candidates.size(), output);
  output[candidates.size()] = scores[2 * candidates.size()];
  return encoding;
}
