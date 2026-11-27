#pragma once

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <new>
#include <pthread.h>

namespace csv_native {

enum class chunk_status : int { reading = 0, done = 1, error = 2 };

struct chunk_result {
  uint32_t size;
  chunk_status status;
};

// A single slot lets the producer decompress while the consumer processes its previous copy.
class chunk_read_ahead {
public:
  using read_chunk = chunk_result (*)(void*, uint8_t*, uint32_t, const std::atomic<bool>&);

  static std::unique_ptr<chunk_read_ahead> start(uint32_t capacity, void* source, read_chunk read) {
    auto ahead = std::unique_ptr<chunk_read_ahead>(new (std::nothrow) chunk_read_ahead(capacity, source, read));
    if (!ahead || !ahead->buffer_ || pthread_create(&ahead->thread_, nullptr, produce, ahead.get()) != 0) {
      return nullptr;
    }
    ahead->started_ = true;
    return ahead;
  }

  ~chunk_read_ahead() {
    if (started_) {
      {
        std::lock_guard lock(mutex_);
        stopping_.store(true, std::memory_order_relaxed);
      }
      changed_.notify_one();
      pthread_join(thread_, nullptr);
    }
  }

  uint32_t read(uint8_t* output, uint32_t capacity) {
    std::unique_lock lock(mutex_);
    if (slot_ != slot_state::ready) {
      changed_.wait(lock, [&] { return slot_ == slot_state::ready || slot_ == slot_state::finished; });
      if (slot_ == slot_state::finished) {
        return 0;
      }
    }

    const uint32_t size = std::min(capacity, published_.size - offset_);
    std::memcpy(output, buffer_.get() + offset_, size);
    offset_ += size;
    if (offset_ == published_.size) {
      status_ = published_.status;
      if (status_ == chunk_status::reading) {
        slot_ = slot_state::empty;
        lock.unlock();
        changed_.notify_one();
      } else {
        slot_ = slot_state::finished;
      }
    }
    return size;
  }

  // The consumer reads and updates this status. EOF or error becomes visible when the slot drains.
  chunk_status status() const { return status_; }

private:
  // The mutex protects the slot state. Only the producer accesses a filling slot,
  // and a ready slot belongs to the consumer until its last byte is copied.
  enum class slot_state : uint8_t { empty, filling, ready, finished };

  chunk_read_ahead(uint32_t capacity, void* source, read_chunk read)
      : buffer_(new (std::nothrow) uint8_t[capacity]), capacity_(capacity), source_(source), read_(read) {}

  static void* produce(void* context) {
    static_cast<chunk_read_ahead*>(context)->produce_chunks();
    return nullptr;
  }

  void produce_chunks() {
    std::unique_lock lock(mutex_);
    while (true) {
      changed_.wait(lock, [&] { return slot_ == slot_state::empty || stopping_.load(std::memory_order_relaxed); });
      if (stopping_.load(std::memory_order_relaxed)) {
        return;
      }
      slot_ = slot_state::filling;
      lock.unlock();
      const auto result = read_(source_, buffer_.get(), capacity_, stopping_);
      lock.lock();
      if (stopping_.load(std::memory_order_relaxed)) {
        return;
      }
      published_ = result;
      offset_ = 0;
      slot_ = slot_state::ready;
      changed_.notify_one();
      if (result.status != chunk_status::reading) {
        return;
      }
    }
  }

  std::unique_ptr<uint8_t[]> buffer_;
  uint32_t capacity_;
  void* source_;
  read_chunk read_;
  std::mutex mutex_;
  std::condition_variable changed_;
  pthread_t thread_{};
  // The decoder can poll for cancellation while filling the slot outside the mutex.
  std::atomic<bool> stopping_{false};
  chunk_result published_{0, chunk_status::reading};
  chunk_status status_ = chunk_status::reading;
  uint32_t offset_ = 0;
  slot_state slot_ = slot_state::empty;
  bool started_ = false;
};

} // namespace csv_native
