;; SPDX-License-Identifier: MIT
;; Synthetic ABI v1 core used by tests: queue one echo effect, then go idle
;; after a feed and expose the fed JSON.
(module
  (memory (export "memory") 2)

  ;; Effect JSON at offset 16; length is checked by the build script/test.
  (data (i32.const 16) "[{\"kind\":\"echo\",\"data\":{\"msg\":\"hi\"},\"id\":1}]")

  (global $queued (mut i32) (i32.const 1))
  (global $synthetic (mut i32) (i32.const 0))
  (global $feed_ptr (mut i32) (i32.const 0))
  (global $feed_len (mut i32) (i32.const 0))

  (func (export "sure_abi_version") (result i32)
    i32.const 1)

  (func (export "sure_init") (param $config_ptr i32) (param $config_len i32) (result i32)
    (global.set $queued (i32.const 1))
    (global.set $synthetic (i32.const 0))
    (global.set $feed_len (i32.const 0))
    i32.const 0)

  (func (export "sure_effects") (result i32)
    i32.const 16)

  (func (export "sure_effects_len") (result i32)
    (if (result i32) (global.get $queued)
      (then (i32.const 44))
      (else (i32.const 0))))

  (func (export "sure_feed")
    (param $kind_ptr i32) (param $kind_len i32) (param $data_ptr i32) (param $data_len i32)
    (result i32)
    (local $dst i32)
    (local $len i32)
    (local.set $dst (i32.const 4096))
    (local.set $len (local.get $data_len))
    (memory.copy (local.get $dst) (local.get $data_ptr) (local.get $len))
    (global.set $feed_ptr (i32.const 4096))
    (global.set $feed_len (local.get $len))
    (global.set $synthetic (i32.const 1))
    (global.set $queued (i32.const 0))
    i32.const 0)

  (func (export "sure_last_feed_ptr") (result i32)
    (global.get $feed_ptr))

  (func (export "sure_last_feed_len") (result i32)
    (global.get $feed_len))

  (func (export "sure_synthetic") (result i32)
    (global.get $synthetic))
)
