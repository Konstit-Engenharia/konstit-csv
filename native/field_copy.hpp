#pragma once

#include <cstddef>
#include <cstring>

namespace csv_native {

// The buffers must be disjoint. Fixed-width copies from both ends stay within the field.
inline void copy_field_bytes(char* destination, const char* source, std::size_t size) {
  if (size > 16) {
    std::memcpy(destination, source, size);
  } else if (size >= 8) {
    std::memcpy(destination, source, 8);
    std::memcpy(destination + size - 8, source + size - 8, 8);
  } else if (size >= 4) {
    std::memcpy(destination, source, 4);
    std::memcpy(destination + size - 4, source + size - 4, 4);
  } else if (size >= 2) {
    std::memcpy(destination, source, 2);
    std::memcpy(destination + size - 2, source + size - 2, 2);
  } else if (size != 0) {
    *destination = *source;
  }
}

} // namespace csv_native
