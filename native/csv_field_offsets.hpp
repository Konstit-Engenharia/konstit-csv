#pragma once

#include <cstddef>
#include <cstdint>
#include <limits>
#include <vector>

namespace csv_native {

// Field offsets are cumulative byte positions. Both widths start with a zero
// sentinel.
class csv_field_offsets {
public:
  explicit csv_field_offsets(bool compact = false) : narrow_(compact ? 1 : 0), wide_(compact ? 0 : 1) {}

  bool compact() const { return !narrow_.empty(); }
  size_t size() const { return compact() ? narrow_.size() : wide_.size(); }
  size_t max_size() const { return wide_.max_size(); }
  size_t capacity_bytes() const { return narrow_.capacity() * sizeof(uint32_t) + wide_.capacity() * sizeof(uint64_t); }
  uint64_t operator[](size_t index) const { return compact() ? narrow_[index] : wide_[index]; }
  uint64_t back() const { return compact() ? narrow_.back() : wide_.back(); }
  const uint32_t* narrow_data() const { return compact() ? narrow_.data() : nullptr; }
  const uint64_t* wide_data() const { return compact() ? nullptr : wide_.data(); }

  void reserve(size_t count) {
    if (compact()) {
      narrow_.reserve(count);
    } else {
      wide_.reserve(count);
    }
  }

  void truncate(size_t count) {
    if (compact()) {
      narrow_.resize(count);
    } else {
      wide_.resize(count);
    }
  }

  void push_back(uint64_t offset) {
    if (compact() && offset <= narrow_limit) {
      narrow_.push_back(static_cast<uint32_t>(offset));
    } else {
      widen().push_back(offset);
    }
  }

  template <typename Fill> void append(size_t count, uint64_t end, Fill&& fill) {
    const auto extend = [&](auto& offsets) {
      const size_t first = offsets.size();
      offsets.resize(first + count);
      fill(offsets.data() + first);
    };
    if (compact() && end <= narrow_limit) {
      extend(narrow_);
    } else {
      extend(widen());
    }
  }

  std::vector<uint64_t>& widen() {
    if (compact()) {
      wide_.assign(narrow_.begin(), narrow_.end());
      std::vector<uint32_t>{}.swap(narrow_);
    }
    return wide_;
  }

private:
  static constexpr uint32_t narrow_limit = std::numeric_limits<uint32_t>::max();

  std::vector<uint32_t> narrow_;
  std::vector<uint64_t> wide_;
};

} // namespace csv_native
