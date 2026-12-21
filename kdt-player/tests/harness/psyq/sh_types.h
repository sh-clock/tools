/* sh_types.h — common integer types for the harness. */
#ifndef SH_TYPES_H
#define SH_TYPES_H
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

typedef uint8_t  u8;
typedef uint16_t u16;
typedef uint32_t u32;
typedef uint64_t u64;
typedef int8_t   s8;
typedef int16_t  s16;
typedef int32_t  s32;
typedef int64_t  s64;

/* The decomp's size asserts assume the PS1 32-bit ABI (4-byte pointers); allow
 * overriding for 64-bit harness builds where only semantics, not byte layout,
 * matter for pointer-bearing structs. */
#ifndef STATIC_ASSERT_SIZEOF
#define STATIC_ASSERT_SIZEOF(t, n) _Static_assert(sizeof(t) == (n), #t " size")
#endif
#define NO_VALUE (-1)

#endif

/* harness extras for compiling the decomp libsd verbatim */
#ifndef STATIC_ASSERT
#define STATIC_ASSERT(cond, name) _Static_assert(cond, #name)
#endif
#define Q7_CLAMPED(x) (127)   /* Q7_CLAMPED(1.0f) — only used by SdVbOpenOne (unused path) */
#define EvSpINT 0x2000
#define EvMdINTR 0x1000
