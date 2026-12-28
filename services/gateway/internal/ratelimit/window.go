package ratelimit

import (
	"math"
	"sync"
	"time"
)

// maxWindowKeys bounds one generation of a window. Past it, new keys are let
// through uncounted and the known ones stay limited (they may take a generation
// to twice this size): dropping the table would let anyone with enough
// addresses reset everybody's count.
const maxWindowKeys = 50_000

// window counts events per key over a sliding minute, in process. It keeps two
// fixed one-minute generations and weighs the older one by how much of it is
// still inside the sliding minute, so a key costs one map entry however many
// events it has, and expiry is dropping a map.
type window struct {
	mu        sync.Mutex
	length    time.Duration
	maxKeys   int
	slot      int64
	cur, prev map[string]int
}

func newWindow() *window {
	return &window{length: time.Minute, maxKeys: maxWindowKeys, cur: map[string]int{}}
}

// take counts one event for key unless that would exceed limit. A refused event
// is not counted; retryAfter is when the next one would be accepted.
func (w *window) take(key string, limit int, now time.Time) (ok bool, retryAfter time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.rotate(now)
	if w.estimate(key, now) >= limit {
		return false, w.wait(key, limit, now)
	}
	w.count(key)
	return true, 0
}

// add counts one event for key.
func (w *window) add(key string, now time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.rotate(now)
	w.count(key)
}

// full reports whether key has used up limit, without counting.
func (w *window) full(key string, limit int, now time.Time) (bool, time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.rotate(now)
	if w.estimate(key, now) < limit {
		return false, 0
	}
	return true, w.wait(key, limit, now)
}

func (w *window) rotate(now time.Time) {
	slot := now.UnixNano() / int64(w.length)
	switch {
	case slot == w.slot, slot == w.slot-1:
		// Same generation. One behind is a caller that read the clock just
		// before another one rotated.
		return
	case slot == w.slot+1:
		w.prev = w.cur
	default:
		// Idle for a while, or the clock was set back: start over rather than
		// wait for it to catch up.
		w.prev = nil
	}
	w.cur, w.slot = map[string]int{}, slot
}

func (w *window) count(key string) {
	if _, counted := w.cur[key]; !counted && len(w.cur) >= w.maxKeys {
		if _, known := w.prev[key]; !known || len(w.cur) >= 2*w.maxKeys {
			return
		}
	}
	w.cur[key]++
}

// elapsed is how far now is into the current generation, 0..1.
func (w *window) elapsed(now time.Time) float64 {
	f := float64(now.UnixNano()-w.slot*int64(w.length)) / float64(w.length)
	return min(max(f, 0), 1)
}

func (w *window) estimate(key string, now time.Time) int {
	return w.cur[key] + int(math.Round(float64(w.prev[key])*(1-w.elapsed(now))))
}

// wait is how long until the estimate for key drops below limit if nothing else
// is counted.
func (w *window) wait(key string, limit int, now time.Time) time.Duration {
	allowed := float64(limit) - 1
	cur, prev, at := float64(w.cur[key]), float64(w.prev[key]), w.elapsed(now)
	var until float64 // in generations from the start of the current one
	if cur <= allowed && prev > 0 {
		until = 1 - (allowed-cur)/prev
	} else if cur > 0 {
		until = 2 - allowed/cur
	}
	return time.Duration(max(until-at, 0) * float64(w.length))
}
