; Bit-exact equivalence of the NEON and SSE2 kernels that the native extractor uses with a scalar specification.
;
; Kernels (each with its NEON form, its SSE2 form, and a scalar specification):
;   1. tmt_simd_scan(source, delimiter, extra)  native/runtime/tmt_simd_scan.h, called by the patched
;      line_comment (13, 10) and string_end (delimiter, 92) loops
;   2. tmt_comment_run(source, newline)        native/runtime/tmt_simd_scan.h, called by the patched block_comment
;   3. plain_ascii_block(source)               native/positions.c
; The other kernels of tmt_simd_scan.h (JSX runs, type erasure, projection masks) have no caller in the shipped
; C and are outside this file.
;
; The intrinsics are modelled from their architectural definitions:
;   vld1q_u8 / _mm_loadu_si128   16 bytes b0..b15 (b16 for the second load of tmt_comment_run)
;   vceqq_u8 / _mm_cmpeq_epi8    #xff where equal, #x00 otherwise
;   vorrq_u8, vandq_u8 / _mm_or_si128, _mm_and_si128   bitwise on each byte
;   vbslq_u8(m, a, b)            (bvor (bvand m a) (bvand (bvnot m) b)) on each byte
;   vminvq_u8 / vmaxvq_u8        unsigned minimum / maximum over the 16 bytes
;   _mm_movemask_epi8            16-bit mask of the most significant bits, lane i at bit i
;   __builtin_ctz(mask)          index of the lowest set bit (mask != 0 is checked by the caller)
; The NEON and SSE2 forms are transcribed from the C sources by hand; that correspondence is part of the trusted
; base. verification/cbmc/verify_simd_kernels.c checks the real C sources against the same scalar specification
; with C models of the intrinsics, so a change to the C that this file misses is still caught there.
;
; Every check-sat below must answer unsat: no input distinguishes the two sides. Inputs are all 2^128 (2^136 with
; the 17th byte, plus the delimiter, extra, and newline arguments) values.

(set-logic QF_BV)

(define-fun eq8 ((a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8) (ite (= a b) #xff #x00))
(define-fun umin8 ((a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8) (ite (bvult b a) b a))
(define-fun umax8 ((a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8) (ite (bvugt b a) b a))
(define-fun msb ((a (_ BitVec 8))) (_ BitVec 1) ((_ extract 7 7) a))
(define-fun bsl ((m (_ BitVec 8)) (a (_ BitVec 8)) (b (_ BitVec 8))) (_ BitVec 8)
  (bvor (bvand m a) (bvand (bvnot m) b)))

(define-fun vminv
  ((m0 (_ BitVec 8)) (m1 (_ BitVec 8)) (m2 (_ BitVec 8)) (m3 (_ BitVec 8))
   (m4 (_ BitVec 8)) (m5 (_ BitVec 8)) (m6 (_ BitVec 8)) (m7 (_ BitVec 8))
   (m8 (_ BitVec 8)) (m9 (_ BitVec 8)) (m10 (_ BitVec 8)) (m11 (_ BitVec 8))
   (m12 (_ BitVec 8)) (m13 (_ BitVec 8)) (m14 (_ BitVec 8)) (m15 (_ BitVec 8))) (_ BitVec 8)
  (umin8 (umin8 (umin8 (umin8 m0 m1) (umin8 m2 m3)) (umin8 (umin8 m4 m5) (umin8 m6 m7)))
         (umin8 (umin8 (umin8 m8 m9) (umin8 m10 m11)) (umin8 (umin8 m12 m13) (umin8 m14 m15)))))

(define-fun vmaxv
  ((m0 (_ BitVec 8)) (m1 (_ BitVec 8)) (m2 (_ BitVec 8)) (m3 (_ BitVec 8))
   (m4 (_ BitVec 8)) (m5 (_ BitVec 8)) (m6 (_ BitVec 8)) (m7 (_ BitVec 8))
   (m8 (_ BitVec 8)) (m9 (_ BitVec 8)) (m10 (_ BitVec 8)) (m11 (_ BitVec 8))
   (m12 (_ BitVec 8)) (m13 (_ BitVec 8)) (m14 (_ BitVec 8)) (m15 (_ BitVec 8))) (_ BitVec 8)
  (umax8 (umax8 (umax8 (umax8 m0 m1) (umax8 m2 m3)) (umax8 (umax8 m4 m5) (umax8 m6 m7)))
         (umax8 (umax8 (umax8 m8 m9) (umax8 m10 m11)) (umax8 (umax8 m12 m13) (umax8 m14 m15)))))

(define-fun movemask
  ((m0 (_ BitVec 8)) (m1 (_ BitVec 8)) (m2 (_ BitVec 8)) (m3 (_ BitVec 8))
   (m4 (_ BitVec 8)) (m5 (_ BitVec 8)) (m6 (_ BitVec 8)) (m7 (_ BitVec 8))
   (m8 (_ BitVec 8)) (m9 (_ BitVec 8)) (m10 (_ BitVec 8)) (m11 (_ BitVec 8))
   (m12 (_ BitVec 8)) (m13 (_ BitVec 8)) (m14 (_ BitVec 8)) (m15 (_ BitVec 8))) (_ BitVec 16)
  (concat (msb m15) (msb m14) (msb m13) (msb m12) (msb m11) (msb m10) (msb m9) (msb m8)
          (msb m7) (msb m6) (msb m5) (msb m4) (msb m3) (msb m2) (msb m1) (msb m0)))

; __builtin_ctz on a nonzero 16-bit mask; the SSE2 kernels return 16 themselves when the mask is zero.
(define-fun ctz16 ((m (_ BitVec 16))) (_ BitVec 8)
  (ite (= ((_ extract 0 0) m) #b1) #x00 (ite (= ((_ extract 1 1) m) #b1) #x01
  (ite (= ((_ extract 2 2) m) #b1) #x02 (ite (= ((_ extract 3 3) m) #b1) #x03
  (ite (= ((_ extract 4 4) m) #b1) #x04 (ite (= ((_ extract 5 5) m) #b1) #x05
  (ite (= ((_ extract 6 6) m) #b1) #x06 (ite (= ((_ extract 7 7) m) #b1) #x07
  (ite (= ((_ extract 8 8) m) #b1) #x08 (ite (= ((_ extract 9 9) m) #b1) #x09
  (ite (= ((_ extract 10 10) m) #b1) #x0a (ite (= ((_ extract 11 11) m) #b1) #x0b
  (ite (= ((_ extract 12 12) m) #b1) #x0c (ite (= ((_ extract 13 13) m) #b1) #x0d
  (ite (= ((_ extract 14 14) m) #b1) #x0e #x0f))))))))))))))))
(define-fun sse_first ((m (_ BitVec 16))) (_ BitVec 8) (ite (= m #x0000) #x10 (ctz16 m)))

; The scalar specification of a scan: the first lane whose predicate holds, or 16.
(define-fun first_lane
  ((h0 Bool) (h1 Bool) (h2 Bool) (h3 Bool) (h4 Bool) (h5 Bool) (h6 Bool) (h7 Bool)
   (h8 Bool) (h9 Bool) (h10 Bool) (h11 Bool) (h12 Bool) (h13 Bool) (h14 Bool) (h15 Bool)) (_ BitVec 8)
  (ite h0 #x00 (ite h1 #x01 (ite h2 #x02 (ite h3 #x03 (ite h4 #x04 (ite h5 #x05 (ite h6 #x06 (ite h7 #x07
  (ite h8 #x08 (ite h9 #x09 (ite h10 #x0a (ite h11 #x0b (ite h12 #x0c (ite h13 #x0d (ite h14 #x0e
  (ite h15 #x0f #x10)))))))))))))))))

(declare-const b0 (_ BitVec 8)) (declare-const b1 (_ BitVec 8)) (declare-const b2 (_ BitVec 8))
(declare-const b3 (_ BitVec 8)) (declare-const b4 (_ BitVec 8)) (declare-const b5 (_ BitVec 8))
(declare-const b6 (_ BitVec 8)) (declare-const b7 (_ BitVec 8)) (declare-const b8 (_ BitVec 8))
(declare-const b9 (_ BitVec 8)) (declare-const b10 (_ BitVec 8)) (declare-const b11 (_ BitVec 8))
(declare-const b12 (_ BitVec 8)) (declare-const b13 (_ BitVec 8)) (declare-const b14 (_ BitVec 8))
(declare-const b15 (_ BitVec 8)) (declare-const b16 (_ BitVec 8))
(declare-const delimiter (_ BitVec 8))
(declare-const extra (_ BitVec 8))
(declare-const newline Bool)

; ---------------------------------------------------------------------------------------------------------------
; 1. tmt_simd_scan
;   NEON: hits = (b==13)|(b==10)|(b==226)|(b==delimiter)|(b==extra); vminvq_u8(vbslq_u8(hits, lanes, dup(16)))
;   SSE2: the same hits; mask = _mm_movemask_epi8(hits); mask ? ctz(mask) : 16
;   spec: the first lane whose byte is 13, 10, 226, delimiter, or extra, else 16
; ---------------------------------------------------------------------------------------------------------------
(define-fun scan_hit ((b (_ BitVec 8))) (_ BitVec 8)
  (bvor (bvor (bvor (bvor (eq8 b #x0d) (eq8 b #x0a)) (eq8 b #xe2)) (eq8 b delimiter)) (eq8 b extra)))
(define-fun scan_spec ((b (_ BitVec 8))) Bool
  (or (= b #x0d) (= b #x0a) (= b #xe2) (= b delimiter) (= b extra)))

(define-fun scan_neon () (_ BitVec 8)
  (vminv (bsl (scan_hit b0) #x00 #x10) (bsl (scan_hit b1) #x01 #x10) (bsl (scan_hit b2) #x02 #x10)
         (bsl (scan_hit b3) #x03 #x10) (bsl (scan_hit b4) #x04 #x10) (bsl (scan_hit b5) #x05 #x10)
         (bsl (scan_hit b6) #x06 #x10) (bsl (scan_hit b7) #x07 #x10) (bsl (scan_hit b8) #x08 #x10)
         (bsl (scan_hit b9) #x09 #x10) (bsl (scan_hit b10) #x0a #x10) (bsl (scan_hit b11) #x0b #x10)
         (bsl (scan_hit b12) #x0c #x10) (bsl (scan_hit b13) #x0d #x10) (bsl (scan_hit b14) #x0e #x10)
         (bsl (scan_hit b15) #x0f #x10)))
(define-fun scan_sse () (_ BitVec 8)
  (sse_first (movemask (scan_hit b0) (scan_hit b1) (scan_hit b2) (scan_hit b3) (scan_hit b4) (scan_hit b5)
                       (scan_hit b6) (scan_hit b7) (scan_hit b8) (scan_hit b9) (scan_hit b10) (scan_hit b11)
                       (scan_hit b12) (scan_hit b13) (scan_hit b14) (scan_hit b15))))
(define-fun scan_scalar () (_ BitVec 8)
  (first_lane (scan_spec b0) (scan_spec b1) (scan_spec b2) (scan_spec b3) (scan_spec b4) (scan_spec b5)
              (scan_spec b6) (scan_spec b7) (scan_spec b8) (scan_spec b9) (scan_spec b10) (scan_spec b11)
              (scan_spec b12) (scan_spec b13) (scan_spec b14) (scan_spec b15)))

(echo "tmt_simd_scan: NEON == scalar specification")
(push 1)
(assert (not (= scan_neon scan_scalar)))
(check-sat)
(pop 1)
(echo "tmt_simd_scan: SSE2 == scalar specification")
(push 1)
(assert (not (= scan_sse scan_scalar)))
(check-sat)
(pop 1)

; ---------------------------------------------------------------------------------------------------------------
; 2. tmt_comment_run (17 bytes)
;   hits = ((b[i]=='*') & (b[i+1]=='/')) | (newline ? 0 : (b[i]==13)|(b[i]==10)|(b[i]==226))
;   NEON: vminvq_u8(vbslq_u8(hits, lanes, dup(16)));  SSE2: mask ? ctz(mask) : 16
;   spec: the first lane that starts the terminator, or before a line break the first possible line break start
; ---------------------------------------------------------------------------------------------------------------
(define-fun run_hit ((b (_ BitVec 8)) (next (_ BitVec 8))) (_ BitVec 8)
  (let ((terminator (bvand (eq8 b #x2a) (eq8 next #x2f))))
    (ite newline terminator (bvor terminator (bvor (bvor (eq8 b #x0d) (eq8 b #x0a)) (eq8 b #xe2))))))
(define-fun run_spec ((b (_ BitVec 8)) (next (_ BitVec 8))) Bool
  (or (and (= b #x2a) (= next #x2f)) (and (not newline) (or (= b #x0d) (= b #x0a) (= b #xe2)))))

(define-fun run_neon () (_ BitVec 8)
  (vminv (bsl (run_hit b0 b1) #x00 #x10) (bsl (run_hit b1 b2) #x01 #x10) (bsl (run_hit b2 b3) #x02 #x10)
         (bsl (run_hit b3 b4) #x03 #x10) (bsl (run_hit b4 b5) #x04 #x10) (bsl (run_hit b5 b6) #x05 #x10)
         (bsl (run_hit b6 b7) #x06 #x10) (bsl (run_hit b7 b8) #x07 #x10) (bsl (run_hit b8 b9) #x08 #x10)
         (bsl (run_hit b9 b10) #x09 #x10) (bsl (run_hit b10 b11) #x0a #x10) (bsl (run_hit b11 b12) #x0b #x10)
         (bsl (run_hit b12 b13) #x0c #x10) (bsl (run_hit b13 b14) #x0d #x10) (bsl (run_hit b14 b15) #x0e #x10)
         (bsl (run_hit b15 b16) #x0f #x10)))
(define-fun run_sse () (_ BitVec 8)
  (sse_first (movemask (run_hit b0 b1) (run_hit b1 b2) (run_hit b2 b3) (run_hit b3 b4) (run_hit b4 b5)
                       (run_hit b5 b6) (run_hit b6 b7) (run_hit b7 b8) (run_hit b8 b9) (run_hit b9 b10)
                       (run_hit b10 b11) (run_hit b11 b12) (run_hit b12 b13) (run_hit b13 b14)
                       (run_hit b14 b15) (run_hit b15 b16))))
(define-fun run_scalar () (_ BitVec 8)
  (first_lane (run_spec b0 b1) (run_spec b1 b2) (run_spec b2 b3) (run_spec b3 b4) (run_spec b4 b5)
              (run_spec b5 b6) (run_spec b6 b7) (run_spec b7 b8) (run_spec b8 b9) (run_spec b9 b10)
              (run_spec b10 b11) (run_spec b11 b12) (run_spec b12 b13) (run_spec b13 b14)
              (run_spec b14 b15) (run_spec b15 b16)))

(echo "tmt_comment_run: NEON == scalar specification")
(push 1)
(assert (not (= run_neon run_scalar)))
(check-sat)
(pop 1)
(echo "tmt_comment_run: SSE2 == scalar specification")
(push 1)
(assert (not (= run_sse run_scalar)))
(check-sat)
(pop 1)

; ---------------------------------------------------------------------------------------------------------------
; 3. plain_ascii_block (native/positions.c)
;   NEON: endings = (b==13)|(b==10); vmaxvq_u8(bytes | endings) < 128
;   SSE2: the same endings; _mm_movemask_epi8(bytes | endings) == 0
;   spec: every byte is below 128 and is neither CR nor LF
; ---------------------------------------------------------------------------------------------------------------
(define-fun plain_lane ((b (_ BitVec 8))) (_ BitVec 8) (bvor b (bvor (eq8 b #x0d) (eq8 b #x0a))))
(define-fun plain_spec ((b (_ BitVec 8))) Bool
  (and (bvult b #x80) (not (= b #x0d)) (not (= b #x0a))))

(define-fun plain_neon () Bool
  (bvult (vmaxv (plain_lane b0) (plain_lane b1) (plain_lane b2) (plain_lane b3) (plain_lane b4)
                (plain_lane b5) (plain_lane b6) (plain_lane b7) (plain_lane b8) (plain_lane b9)
                (plain_lane b10) (plain_lane b11) (plain_lane b12) (plain_lane b13) (plain_lane b14)
                (plain_lane b15)) #x80))
(define-fun plain_sse () Bool
  (= (movemask (plain_lane b0) (plain_lane b1) (plain_lane b2) (plain_lane b3) (plain_lane b4)
               (plain_lane b5) (plain_lane b6) (plain_lane b7) (plain_lane b8) (plain_lane b9)
               (plain_lane b10) (plain_lane b11) (plain_lane b12) (plain_lane b13) (plain_lane b14)
               (plain_lane b15)) #x0000))
(define-fun plain_scalar () Bool
  (and (plain_spec b0) (plain_spec b1) (plain_spec b2) (plain_spec b3) (plain_spec b4) (plain_spec b5)
       (plain_spec b6) (plain_spec b7) (plain_spec b8) (plain_spec b9) (plain_spec b10) (plain_spec b11)
       (plain_spec b12) (plain_spec b13) (plain_spec b14) (plain_spec b15)))

(echo "plain_ascii_block: NEON == scalar specification")
(push 1)
(assert (not (= plain_neon plain_scalar)))
(check-sat)
(pop 1)
(echo "plain_ascii_block: SSE2 == scalar specification")
(push 1)
(assert (not (= plain_sse plain_scalar)))
(check-sat)
(pop 1)
