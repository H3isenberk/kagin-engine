// KIE Zero-Copy Runtime Lab: data-layout and hand-off benchmarks for a C++ simulation core
// that feeds Godot (for example through GDExtension into a MultiMesh buffer).
// Standalone: no Godot headers. Build: c++ -O2 -std=c++17 -pthread zerocopy_bench.cpp
// Output: one JSON object on stdout. Every measurement also checks its result.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <thread>
#include <vector>

using Clock = std::chrono::steady_clock;
static double ms_since(Clock::time_point t) { return std::chrono::duration<double, std::milli>(Clock::now() - t).count(); }

struct EntityAoS { float px, py, pz, vx, vy, vz, mass, pad; };

template <class F> static double best_of(int reps, F f) {
  double best = 1e300;
  for (int r = 0; r < reps; r++) { auto t = Clock::now(); f(); best = std::min(best, ms_since(t)); }
  return best;
}

// 1. Layout: integrate positions, AoS vs SoA. Same arithmetic, results must match exactly.
static void layout(size_t n, int steps, FILE* o) {
  std::vector<EntityAoS> a(n);
  std::vector<float> px(n), py(n), pz(n), vx(n), vy(n), vz(n);
  for (size_t i = 0; i < n; i++) {
    float f = float(i % 1000) * 0.001f;
    a[i] = {f, f * 2, f * 3, 0.1f + f, -0.2f, 0.05f, 1, 0};
    px[i] = f; py[i] = f * 2; pz[i] = f * 3; vx[i] = 0.1f + f; vy[i] = -0.2f; vz[i] = 0.05f;
  }
  const float dt = 0.016f;
  double aos = best_of(3, [&] { for (int s = 0; s < steps; s++) for (auto& e : a) { e.px += e.vx * dt; e.py += e.vy * dt; e.pz += e.vz * dt; } });
  double soa = best_of(3, [&] { for (int s = 0; s < steps; s++) for (size_t i = 0; i < n; i++) { px[i] += vx[i] * dt; py[i] += vy[i] * dt; pz[i] += vz[i] * dt; } });
  bool same = true;
  for (size_t i = 0; i < n; i += 997) same &= a[i].px == px[i] && a[i].py == py[i] && a[i].pz == pz[i];
  fprintf(o, "\"layout\":{\"entities\":%zu,\"steps\":%d,\"aos_ms\":%.3f,\"soa_ms\":%.3f,\"results_match\":%s,\"note\":\"SoA lets the compiler vectorise the loop; AoS drags mass/pad through cache\"}", n, steps, aos, soa, same ? "true" : "false");
}

// 2. Sync to a renderer buffer of 12 floats per instance (a 3x4 transform, as Godot's MultiMesh uses).
struct Sink { virtual void set_instance(size_t i, const float* t12) = 0; virtual ~Sink() = default; };
struct BufferSink : Sink { std::vector<float> buf; explicit BufferSink(size_t n) : buf(n * 12) {} void set_instance(size_t i, const float* t) override { std::memcpy(&buf[i * 12], t, 48); } };
static void sync(size_t n, FILE* o) {
  std::vector<float> px(n), py(n), pz(n);
  for (size_t i = 0; i < n; i++) { px[i] = float(i); py[i] = float(i) * 0.5f; pz[i] = 1; }
  std::unique_ptr<Sink> sink(new BufferSink(n));
  double per_call = best_of(5, [&] { float t[12] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0}; for (size_t i = 0; i < n; i++) { t[3] = px[i]; t[7] = py[i]; t[11] = pz[i]; sink->set_instance(i, t); } });
  std::vector<float> batch(n * 12);
  double batched = best_of(5, [&] { for (size_t i = 0; i < n; i++) { float* t = &batch[i * 12]; t[0] = 1; t[1] = 0; t[2] = 0; t[3] = px[i]; t[4] = 0; t[5] = 1; t[6] = 0; t[7] = py[i]; t[8] = 0; t[9] = 0; t[10] = 1; t[11] = pz[i]; } });
  std::vector<float> dest(n * 12);
  double copy = best_of(5, [&] { std::memcpy(dest.data(), batch.data(), n * 48); });
  bool same = std::memcmp(static_cast<BufferSink*>(sink.get())->buf.data(), batch.data(), n * 48) == 0;
  fprintf(o, "\"sync\":{\"instances\":%zu,\"per_instance_virtual_call_ms\":%.3f,\"batched_fill_ms\":%.3f,\"bulk_copy_ms\":%.3f,\"bytes\":%zu,\"results_match\":%s,\"note\":\"bulk_copy is the cost a buffer hand-off adds; a zero-copy hand-off would remove only that part\"}", n, per_call, batched, copy, n * 48, same ? "true" : "false");
}

// 3. Producer/consumer hand-off with a triple buffer. Three indices: the producer owns `back`,
// the consumer owns `front`, and `middle` (plus a NEW bit) is swapped atomically between them,
// so neither side ever touches a buffer the other owns. The producer writes frame f into every
// slot; the consumer checks each buffer it takes. A torn read (mixed frame ids inside one buffer)
// or a frame going backwards is counted, and must be zero.
static void handoff(size_t n, int frames, FILE* o) {
  std::vector<uint32_t> bufs[3];
  for (auto& b : bufs) b.assign(n, 0);
  constexpr int NEW = 4;
  std::atomic<int> middle{1};
  std::atomic<bool> done{false};
  long torn = 0, consumed = 0;
  auto t0 = Clock::now();
  std::thread consumer([&] {
    int front = 2;
    uint32_t last = 0;
    for (;;) {
      bool finished = done.load(std::memory_order_acquire);
      if (middle.load(std::memory_order_acquire) & NEW) {
        front = middle.exchange(front, std::memory_order_acq_rel) & 3;
        const auto& b = bufs[front];
        uint32_t f = b[0];
        for (size_t i = 1; i < n; i++) if (b[i] != f) { torn++; break; }
        if (f < last) torn++;
        last = f;
        consumed++;
      } else if (finished) break;
      else std::this_thread::yield();
    }
  });
  int back = 0;
  for (int f = 1; f <= frames; f++) {
    auto& b = bufs[back];
    for (size_t i = 0; i < n; i++) b[i] = uint32_t(f);
    back = middle.exchange(back | NEW, std::memory_order_acq_rel) & 3;
  }
  done.store(true, std::memory_order_release);
  consumer.join();
  double ms = ms_since(t0);
  fprintf(o, "\"handoff\":{\"slots\":%zu,\"frames_produced\":%d,\"frames_consumed\":%ld,\"torn_or_backwards\":%ld,\"ms\":%.3f,\"note\":\"triple buffer, one producer and one consumer; skipped frames are expected, torn frames are a bug\"}", n, frames, consumed, torn, ms);
}

int main(int argc, char** argv) {
  size_t n = argc > 1 ? std::strtoull(argv[1], nullptr, 10) : 1000000;
  if (n < 1000 || n > 20000000) n = 1000000;
  FILE* o = stdout;
  fprintf(o, "{\"entities\":%zu,", n);
  layout(n, 20, o); fputc(',', o);
  sync(n / 10, o); fputc(',', o);
  handoff(n / 100, 2000, o);
  fprintf(o, "}\n");
  return 0;
}
