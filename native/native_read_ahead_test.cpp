#include "chunk_read_ahead.hpp"
#include <catch2/catch_test_macros.hpp>
#include <catch2/generators/catch_generators.hpp>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <semaphore>
#include <span>
#include <string>
#include <string_view>
#include <thread>

namespace {

using csv_native::chunk_read_ahead;
using csv_native::chunk_result;
using csv_native::chunk_status;

struct chunk_source {
  struct chunk {
    std::string_view bytes;
    chunk_status status;
  };

  std::span<const chunk> chunks;
  size_t reads = 0;

  static chunk_result read(void* context, uint8_t* output, uint32_t capacity, const std::atomic<bool>&) {
    auto& source = *static_cast<chunk_source*>(context);
    const auto index = source.reads++;
    if (index >= source.chunks.size()) {
      return {0, chunk_status::error};
    }
    const auto [bytes, status] = source.chunks[index];
    if (bytes.size() > capacity) {
      return {0, chunk_status::error};
    }
    if (!bytes.empty()) {
      std::memcpy(output, bytes.data(), bytes.size());
    }
    return {static_cast<uint32_t>(bytes.size()), status};
  }
};

std::string read_bytes(chunk_read_ahead& ahead, uint32_t capacity) {
  std::string output(capacity, '\0');
  output.resize(ahead.read(reinterpret_cast<uint8_t*>(output.data()), capacity));
  return output;
}

} // namespace

TEST_CASE("native read-ahead delivers bytes before publishing terminal status", "[read-ahead]") {
  const auto terminal = GENERATE(chunk_status::done, chunk_status::error);
  const bool terminal_has_bytes = GENERATE(false, true);
  const chunk_source::chunk chunks[] = {
      {"abcde", chunk_status::reading},
      {terminal_has_bytes ? "fghi" : "", terminal},
  };
  chunk_source source{chunks};
  auto ahead = chunk_read_ahead::start(8, &source, chunk_source::read);
  REQUIRE(ahead != nullptr);

  REQUIRE(read_bytes(*ahead, 2) == "ab");
  REQUIRE(ahead->status() == chunk_status::reading);
  REQUIRE(read_bytes(*ahead, 2) == "cd");
  REQUIRE(ahead->status() == chunk_status::reading);
  REQUIRE(read_bytes(*ahead, 4) == "e");
  REQUIRE(ahead->status() == chunk_status::reading);

  if (terminal_has_bytes) {
    REQUIRE(read_bytes(*ahead, 3) == "fgh");
    REQUIRE(ahead->status() == chunk_status::reading);
    REQUIRE(read_bytes(*ahead, 3) == "i");
  } else {
    REQUIRE(read_bytes(*ahead, 3).empty());
  }
  REQUIRE(ahead->status() == terminal);
  REQUIRE(read_bytes(*ahead, 3).empty());
  REQUIRE(ahead->status() == terminal);
  ahead.reset();
  REQUIRE(source.reads == 2);
}

TEST_CASE("native read-ahead cancels with unread bytes in its slot", "[read-ahead]") {
  const chunk_source::chunk chunks[] = {{"abcde", chunk_status::reading}, {"next", chunk_status::done}};
  chunk_source source{chunks};
  auto ahead = chunk_read_ahead::start(8, &source, chunk_source::read);
  REQUIRE(ahead != nullptr);
  REQUIRE(read_bytes(*ahead, 2) == "ab");
  ahead.reset();
  REQUIRE(source.reads == 1);
}

TEST_CASE("native read-ahead cancellation joins an in-flight producer", "[read-ahead]") {
  using namespace std::chrono_literals;
  struct source_state {
    std::binary_semaphore started{0};
    bool observed_stop = false;
  } source;

  auto ahead =
      chunk_read_ahead::start(8, &source, [](void* context, uint8_t*, uint32_t, const std::atomic<bool>& stop) {
        auto& state = *static_cast<source_state*>(context);
        const auto deadline = std::chrono::steady_clock::now() + 5s;
        state.started.release();
        while (!stop.load(std::memory_order_relaxed) && std::chrono::steady_clock::now() < deadline) {
          std::this_thread::yield();
        }
        state.observed_stop = stop.load(std::memory_order_relaxed);
        return chunk_result{0, chunk_status::done};
      });
  REQUIRE(ahead != nullptr);
  REQUIRE(source.started.try_acquire_for(5s));
  ahead.reset();
  REQUIRE(source.observed_stop);
}
