#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <optional>

namespace csv_native {

enum class deflate_extent { exact, upper_bound };

struct deflate_result {
  uint32_t size;
  std::optional<uint64_t> end_offset;
};

class parallel_deflate {
public:
  static bool eligible(uint64_t compressed_size) noexcept;

  // The reader keeps the file descriptor and cancellation flag alive until destruction joins all workers.
  static std::unique_ptr<parallel_deflate> open(int fd, uint64_t offset, uint64_t compressed_size, deflate_extent extent,
                                                 const std::atomic<bool>& stopping) noexcept;
  ~parallel_deflate();

  // A null output advances past bytes that the caller has already decoded.
  std::optional<deflate_result> read(uint8_t* output, uint32_t capacity) noexcept;

private:
  struct state;
  explicit parallel_deflate(std::unique_ptr<state> state) noexcept;

  std::unique_ptr<state> state_;
};

} // namespace csv_native
