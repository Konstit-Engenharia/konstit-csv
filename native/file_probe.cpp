#include <hwy/highway.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>

namespace {
namespace hn = hwy::HWY_NAMESPACE;
using ProbeTag = hn::CappedTag<uint8_t, 32>;
constexpr size_t row_limit = 128;
constexpr auto candidates = std::to_array<uint8_t>({',', '\t', ';', '|', ':', '^', '~', '@'});
struct DelimiterScore {
  enum class Phase : uint8_t { measuring_width, width_disqualified, complete };
  enum class QuotePhase : uint8_t { unquoted, quoted, escaped_quote, at_sample_end };

  size_t next_offset = 0;
  size_t row_start = 0;
  uint32_t rows = 0;
  uint32_t separators = 0;
  uint32_t stable = 0;
  uint32_t quoted_fields = 0;
  uint32_t complete_quoted_fields = 0;
  Phase phase = Phase::measuring_width;
  QuotePhase quote = QuotePhase::unquoted;
  bool saw_separator = false;

  bool complete() const { return phase == Phase::complete; }

  bool needs_width_pass(bool saw_any_separator) const {
    return !complete() && (phase == Phase::measuring_width || !saw_any_separator);
  }

  void finish_record() {
    if (phase == Phase::measuring_width) {
      if (rows == 0)
        stable = separators;
      if (stable == 0 || stable != separators) {
        stable = 0;
        phase = Phase::width_disqualified;
      }
    }
    if (++rows == row_limit)
      phase = Phase::complete;
    saw_separator |= separators != 0;
    complete_quoted_fields += quoted_fields;
    separators = 0;
    quoted_fields = 0;
  }

  void finish_sample(size_t size, bool eof) {
    if (complete() || next_offset != size)
      return;
    if (eof && row_start < size && (quote == QuotePhase::unquoted || quote == QuotePhase::at_sample_end)) {
      quoted_fields += quote == QuotePhase::at_sample_end;
      finish_record();
    }
    phase = Phase::complete;
  }

  void scan(const uint8_t* bytes, size_t size, size_t offset, uint8_t delimiter, uint64_t events) {
    while (events != 0) {
      const size_t i = offset + std::countr_zero(events);
      events &= events - 1;
      const uint8_t byte = bytes[i];
      if (byte == '"') {
        observe_quote(bytes, size, i, delimiter);
        continue;
      }
      if (quote != QuotePhase::unquoted)
        continue;
      if (byte == delimiter) {
        ++separators;
        continue;
      }
      if (i > row_start)
        finish_record();
      row_start = i + 1;
      if (complete())
        break;
    }
  }

private:
  void observe_quote(const uint8_t* bytes, size_t size, size_t i, uint8_t delimiter) {
    switch (quote) {
    case QuotePhase::unquoted:
      if (i == row_start || bytes[i - 1] == delimiter)
        quote = QuotePhase::quoted;
      break;
    case QuotePhase::quoted:
      if (i + 1 == size) {
        quote = QuotePhase::at_sample_end;
      } else if (const uint8_t next = bytes[i + 1]; next == '"') {
        quote = QuotePhase::escaped_quote;
      } else {
        quoted_fields += next == delimiter || next == '\n' || next == '\r';
        quote = QuotePhase::unquoted;
      }
      break;
    case QuotePhase::escaped_quote:
      quote = QuotePhase::quoted;
      break;
    case QuotePhase::at_sample_end:
      break;
    }
  }
};

using DelimiterScores = std::array<DelimiterScore, candidates.size()>;

HWY_ATTR uint64_t quote_and_record_events(ProbeTag d, hn::Vec<ProbeTag> v) {
  const auto eq = [&](uint8_t b) HWY_ATTR { return hn::Eq(v, hn::Set(d, b)); };
  return hn::BitsFromMask(d, hn::Or(eq('"'), hn::Or(eq('\n'), eq('\r'))));
}

HWY_ATTR void finish_delimiter_scores(const uint8_t* bytes, size_t size, bool eof, DelimiterScores& scores) {
  bool need_quote_evidence = false;
  size_t resume_at = size;
  for (size_t i = 0; i < scores.size(); ++i) {
    auto& score = scores[i];
    score.finish_sample(size, eof);
    if (!score.complete())
      resume_at = std::min(resume_at, score.next_offset);
    const uint8_t delimiter = candidates[i];
    // A weak single separator can only win with stronger quote evidence
    // than every alternative, even ones with disqualified widths.
    need_quote_evidence |= score.stable == 1 && score.complete_quoted_fields != 0 &&
                           (delimiter == ':' || delimiter == '^' || delimiter == '~' || delimiter == '@');
  }
  if (!need_quote_evidence)
    return;

  const ProbeTag d;
  const size_t width = hn::Lanes(d);
  for (size_t offset = resume_at; offset < size; offset += width) {
    const size_t n = std::min(width, size - offset);
    const auto v = n == width ? hn::LoadU(d, bytes + offset) : hn::LoadN(d, bytes + offset, n);
    const auto events = quote_and_record_events(d, v) & ((uint64_t{1} << n) - 1);
    bool more = false;
    for (size_t i = 0; i < scores.size(); ++i) {
      auto& score = scores[i];
      if (score.complete())
        continue;
      if (score.next_offset == offset) {
        // Opening quotes still use the candidate delimiter via byte lookbehind.
        score.scan(bytes, size, offset, candidates[i], events);
        score.next_offset = offset + n;
      }
      more |= !score.complete();
    }
    if (!more)
      break;
  }
  for (auto& score : scores)
    score.finish_sample(size, eof);
}

enum Encoding : uint32_t { utf8, latin1, windows1252, contains_nul };
} // namespace

// Output holds stable counts, then valid quoted-field counts, then the largest
// scored row count and an indicator for a separator in any complete row. A
// disqualified candidate's quote count is complete when a weak choice needs it.
extern "C" __attribute__((visibility("default"))) HWY_ATTR uint32_t csv_probe_format_v3(const uint8_t* bytes,
                                                                                        uint32_t size, bool eof,
                                                                                        bool infer_encoding,
                                                                                        uint32_t* output) {
  const ProbeTag d;
  const size_t width = hn::Lanes(d);
  DelimiterScores scores{};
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
    const auto structural = quote_and_record_events(d, v) & active;
    score_delimiters = false;
    for (size_t i = 0; i < candidates.size(); ++i) {
      auto& score = scores[i];
      if (!score.needs_width_pass(saw_separator))
        continue;
      score.scan(bytes, size, offset, candidates[i], structural | bits(eq(candidates[i])));
      score.next_offset = offset + n;
      saw_separator |= score.saw_separator;
      score_delimiters |= score.needs_width_pass(saw_separator);
    }
  }
  if (output != nullptr) {
    finish_delimiter_scores(bytes, size, eof, scores);
    uint32_t complete_rows = 0;
    for (size_t i = 0; i < candidates.size(); ++i) {
      auto& score = scores[i];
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
