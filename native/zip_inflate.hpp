#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <optional>

namespace csv_native {

struct zip_inflate_result {
  uint32_t size;
  bool done;
};

class parallel_zip_inflate {
public:
  static bool eligible(uint64_t compressed_size) noexcept;

  // The reader keeps the file descriptor and cancellation flag alive until destruction joins all workers.
  static std::unique_ptr<parallel_zip_inflate> open(int fd, uint64_t offset, uint64_t compressed_size,
                                                    const std::atomic<bool>& stopping) noexcept;
  ~parallel_zip_inflate();

  std::optional<zip_inflate_result> read(uint8_t* output, uint32_t capacity) noexcept;

private:
  struct state;
  explicit parallel_zip_inflate(std::unique_ptr<state> state) noexcept;

  std::unique_ptr<state> state_;
};

} // namespace csv_native
