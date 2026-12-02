#pragma once

#include "chunk_read_ahead.hpp"

#include <array>
#include <optional>

namespace csv_native {

class zip_read_ahead {
public:
  static std::unique_ptr<zip_read_ahead> start(uint32_t capacity, void* source, chunk_read_ahead::read_chunk read,
                                               const std::array<uint8_t*, 3>& buffers, std::atomic<bool>& stopping) {
    auto ahead =
        std::unique_ptr<zip_read_ahead>(new (std::nothrow) zip_read_ahead(capacity, source, read, buffers, stopping));
    if (!ahead || pthread_create(&ahead->thread_, nullptr, produce, ahead.get()) != 0) {
      return nullptr;
    }
    ahead->started_ = true;
    return ahead;
  }

  ~zip_read_ahead() {
    if (started_) {
      {
        const std::lock_guard lock(mutex_);
        stopping_.store(true, std::memory_order_relaxed);
      }
      changed_.notify_one();
      pthread_join(thread_, nullptr);
    }
  }

  std::optional<uint32_t> take(uint8_t* output, uint64_t capacity) {
    std::unique_lock lock(mutex_);
    auto& slot = slots_[next_consumer_];
    if (slot.output != output || capacity != capacity_) {
      return std::nullopt;
    }
    // Advancing the iterator releases the last buffer to the producer.
    if (held_) {
      slots_[*held_].state = slot_state::free;
      changed_.notify_one();
    }
    changed_.wait(lock, [&] { return slot.state == slot_state::ready; });
    status_ = slot.result.status;
    slot.state = slot_state::held;
    held_ = next_consumer_;
    next_consumer_ = (next_consumer_ + 1) % slots_.size();
    return slot.result.size;
  }

  chunk_status status() const { return status_; }

private:
  enum class slot_state { free, filling, ready, held };

  struct slot {
    uint8_t* output = nullptr;
    chunk_result result{0, chunk_status::reading};
    slot_state state = slot_state::free;
  };

  zip_read_ahead(uint32_t capacity, void* source, chunk_read_ahead::read_chunk read,
                 const std::array<uint8_t*, 3>& buffers, std::atomic<bool>& stopping)
      : capacity_(capacity), source_(source), read_(read), stopping_(stopping) {
    for (size_t i = 0; i < slots_.size(); ++i) {
      slots_[i].output = buffers[i];
    }
  }

  static void* produce(void* context) {
    static_cast<zip_read_ahead*>(context)->produce_chunks();
    return nullptr;
  }

  void produce_chunks() {
    std::unique_lock lock(mutex_);
    size_t next = 0;
    for (;;) {
      auto& slot = slots_[next];
      changed_.wait(lock, [&] { return slot.state == slot_state::free || stopping_.load(std::memory_order_relaxed); });
      if (stopping_.load(std::memory_order_relaxed)) {
        return;
      }
      slot.state = slot_state::filling;
      lock.unlock();
      const auto result = read_(source_, slot.output, capacity_, stopping_);
      lock.lock();
      slot.result = result;
      slot.state = slot_state::ready;
      changed_.notify_one();
      if (result.status != chunk_status::reading) {
        return;
      }
      next = (next + 1) % slots_.size();
    }
  }

  std::array<slot, 3> slots_{};
  const uint32_t capacity_;
  void* const source_;
  const chunk_read_ahead::read_chunk read_;
  std::atomic<bool>& stopping_;
  std::mutex mutex_;
  std::condition_variable changed_;
  pthread_t thread_{};
  bool started_ = false;
  std::optional<size_t> held_;
  size_t next_consumer_ = 0;
  chunk_status status_ = chunk_status::reading;
};

} // namespace csv_native
