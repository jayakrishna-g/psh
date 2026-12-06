"""Render a CPU-engagement profile run as a self-contained HTML report.

Consumes the outputs of the ``cpu_engagement`` profile test
(``tests/integration/test_cpu_engagement.py``): one ``cpu-<mode>-samples.jsonl``
per harness mode plus ``cpu-engagement-summary.json``, and renders one
standalone page — an inline-SVG line chart needs no network, so the file opens
anywhere (chat preview, browser, email):

- a line chart with every mode's CPU timeline overlaid on one grid, stall
  windows shaded,
- a bar chart of avg / p50 / p95 / max per mode over the dense windows,
- the stats table (turns, turns/sec, percentiles, memory, stalls),
- the verdict line: which mode burns more CPU, or that the difference is
  within noise.

A *stall window* is a sample whose preceding window stretched past
``STALL_FACTOR x interval``: the turn loop blocked on something that is not
CPU (measured CPU drops to ~0 — waiting, not computing). Stalls are
env-attributed anomalies in the cairnly-testkit sense: they say nothing about
either mode's CPU cost, so the dense-window stats exclude them, the weighted
average keeps them (they are real elapsed time), and the report lists them
separately instead of hiding them.

Usage:
    python cpu_engagement_report.py --report-dir DIR [--out FILE]

``--out`` defaults to ``<report-dir>/cpu-engagement-report.html``.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

MODE_LABELS = {
    "plan": "计划 plan",
    "dangerous-edit": "跳过权限 dangerous-edit",
    "edit": "默认 edit",
}
MODE_COLORS = ["#0969da", "#1a7f37", "#bf8700", "#8250df"]
NOISE_PERCENT_POINTS = 2.0
STALL_FACTOR = 3.0

LINE_W, LINE_H = 760, 240
BAR_W, BAR_H = 760, 240
PAD_L, PAD_R, PAD_T, PAD_B = 46, 12, 12, 30


def _mode_label(mode: str) -> str:
    return MODE_LABELS.get(mode, mode)


def _load_run(report_dir: Path) -> dict[str, Any]:
    summary = json.loads(
        (report_dir / "cpu-engagement-summary.json").read_text(encoding="utf-8")
    )
    samples: dict[str, list[dict[str, Any]]] = {}
    for mode in summary.get("modes", {}):
        path = report_dir / f"cpu-{mode}-samples.jsonl"
        samples[mode] = [
            json.loads(line)
            for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
    return {"summary": summary, "samples": samples}


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def _median(values: list[float]) -> float:
    return _percentile(values, 50)


def _nice_ceil(value: float) -> float:
    """Round up to the next multiple of 25 for the y-axis (min 100)."""
    step = 25.0
    return max(step, math.ceil(value / step) * step) if value > 0 else step


def mode_stats(mode: str, samples: list[dict[str, Any]], interval: float) -> dict[str, Any]:
    """Recompute one mode's stats from the samples, stalls separated.

    The test's summary carries sample-mean stats; the report recomputes because
    the window lengths are the honest weights: a sample taken after a 446s
    stall is one data point but 44.6 windows of elapsed time, and neither the
    sample mean (under-weights idle) nor a naive turns/sec (mixes stall time
    into the divisor) answers the question the profile exists to answer.
    """
    windows: list[dict[str, Any]] = []
    prev_ts = 0.0
    prev_turns = 0
    for sample in samples:
        ts = float(sample["ts"])
        window = max(ts - prev_ts, 0.001)
        turns_delta = int(sample["turns"]) - prev_turns
        windows.append(
            {
                "ts": ts,
                "window": window,
                "cpu": float(sample["cpu_percent"]),
                "turns_delta": turns_delta,
                "private_bytes": int(sample["private_bytes"]),
            }
        )
        prev_ts, prev_turns = ts, int(sample["turns"])

    stall_threshold = STALL_FACTOR * interval
    stalls = [w for w in windows if w["window"] > stall_threshold]
    dense = [w for w in windows if w["window"] <= stall_threshold]
    dense_cpu = [w["cpu"] for w in dense]
    dense_rates = [w["turns_delta"] / w["window"] for w in dense if w["turns_delta"] > 0]
    # Time-weighted average keeps stalls in: they are real elapsed time, and
    # "average CPU over the conversation" must count the quiet minutes too.
    # But a 446s env stall is half of a mode's wall clock and says nothing
    # about its CPU cost, so mode comparison uses the dense-window mean —
    # "average CPU while actually conversing" — alongside it.
    total_time = sum(w["window"] for w in windows)
    weighted_avg = sum(w["cpu"] * w["window"] for w in windows) / max(total_time, 0.001)
    return {
        "mode": mode,
        "elapsed_seconds": windows[-1]["ts"] if windows else 0.0,
        "samples": len(windows),
        "turns": int(samples[-1]["turns"]) if samples else 0,
        "turns_per_second": _median(dense_rates) if dense_rates else 0.0,
        "cpu_avg_percent": weighted_avg,
        "cpu_dense_avg_percent": sum(dense_cpu) / len(dense_cpu) if dense_cpu else 0.0,
        "cpu_p50_percent": _percentile(dense_cpu, 50),
        "cpu_p95_percent": _percentile(dense_cpu, 95),
        "cpu_max_percent": max(dense_cpu, default=0.0),
        "private_start_bytes": windows[0]["private_bytes"] if windows else 0,
        "private_end_bytes": windows[-1]["private_bytes"] if windows else 0,
        "stalls": [
            {"ts": w["ts"], "window": round(w["window"], 1), "cpu": w["cpu"]}
            for w in stalls
        ],
        "windows": windows,
    }


def _line_chart(series: dict[str, list[dict[str, Any]]], interval: float) -> str:
    """One SVG with every mode's CPU timeline overlaid, stalls shaded."""
    all_windows = [w for samples in series.values() for w in samples]
    max_ts = max((w["ts"] for w in all_windows), default=1.0) or 1.0
    max_cpu = max((w["cpu"] for w in all_windows), default=100.0)
    y_top = _nice_ceil(max(max_cpu * 1.05, 100.0))
    plot_w = LINE_W - PAD_L - PAD_R
    plot_h = LINE_H - PAD_T - PAD_B

    def x(ts: float) -> float:
        return PAD_L + ts / max_ts * plot_w

    def y(cpu: float) -> float:
        return PAD_T + plot_h - cpu / y_top * plot_h

    parts: list[str] = []
    for grid in range(0, int(y_top) + 1, 25):
        parts.append(
            f'<line x1="{PAD_L}" y1="{y(grid):.1f}" x2="{LINE_W - PAD_R}" '
            f'y2="{y(grid):.1f}" stroke="#d0d7de" stroke-width="1"/>'
            f'<text x="{PAD_L - 6}" y="{y(grid):.1f}" text-anchor="end" '
            f'font-size="12" fill="#57606a">{grid}</text>'
        )
    for frac in (0.0, 0.25, 0.5, 0.75, 1.0):
        ts = max_ts * frac
        parts.append(
            f'<text x="{x(ts):.1f}" y="{LINE_H - 8}" text-anchor="middle" '
            f'font-size="12" fill="#57606a">{ts / 60:.1f}m</text>'
        )
    parts.append(
        f'<text x="{PAD_L - 36}" y="{PAD_T + plot_h / 2:.0f}" font-size="12" '
        f'fill="#57606a" text-anchor="middle" '
        f'transform="rotate(-90 {PAD_L - 36} {PAD_T + plot_h / 2:.0f})">'
        f"CPU %（100 = 单核满载）</text>"
    )
    # Stall shading first, so the polylines draw on top.
    for _mode, windows in series.items():
        for w in windows:
            if w["window"] > STALL_FACTOR * interval:
                parts.append(
                    f'<rect x="{x(w["ts"] - w["window"]):.1f}" y="{PAD_T}" '
                    f'width="{x(w["ts"]) - x(w["ts"] - w["window"]):.1f}" '
                    f'height="{plot_h}" fill="#cf222e" fill-opacity="0.12"/>'
                )
    for idx, (mode, windows) in enumerate(series.items()):
        color = MODE_COLORS[idx % len(MODE_COLORS)]
        if len(windows) >= 2:
            points = " ".join(f"{x(w['ts']):.1f},{y(w['cpu']):.1f}" for w in windows)
            # Alternate modes get a dashed stroke so overlaid lines stay
            # readable even when the two curves nearly coincide.
            dash = ' stroke-dasharray="6 3" stroke-opacity="0.85"' if idx % 2 else ""
            parts.append(
                f'<polyline fill="none" stroke="{color}" stroke-width="2"{dash} '
                f'points="{points}"/>'
            )
        legend_x = PAD_L + idx * 190
        parts.append(
            f'<rect x="{legend_x}" y="{LINE_H + 4}" width="14" height="4" '
            f'fill="{color}"/>'
            f'<text x="{legend_x + 20}" y="{LINE_H + 9}" font-size="12" '
            f'fill="#1f2328">{_mode_label(mode)}</text>'
        )
    legend_x = PAD_L + len(series) * 190
    has_stall = any(
        w["window"] > STALL_FACTOR * interval
        for windows in series.values()
        for w in windows
    )
    parts.append(
        f'<rect x="{legend_x}" y="{LINE_H + 4}" width="14" height="4" '
        f'fill="#cf222e" fill-opacity="0.3"/>'
        f'<text x="{legend_x + 20}" y="{LINE_H + 9}" font-size="12" '
        f'fill="#1f2328">停顿窗口（环境等待{"" if has_stall else "，本次无"}）</text>'
    )
    parts.append(
        f'<text x="{LINE_W - PAD_R}" y="{LINE_H + 9}" text-anchor="end" '
        f'font-size="12" fill="#57606a">横轴：时间（分钟）</text>'
    )
    return (
        f'<svg width="100%" height="{LINE_H + 22}" '
        f'viewBox="0 0 {LINE_W} {LINE_H + 22}">{"".join(parts)}</svg>'
    )


def _bar_chart(stats: dict[str, dict[str, Any]]) -> str:
    """Grouped bars: one group per metric, one bar per mode (dense windows)."""
    metrics = [
        ("cpu_dense_avg_percent", "密集平均"),
        ("cpu_p50_percent", "p50"),
        ("cpu_p95_percent", "p95"),
        ("cpu_max_percent", "峰值 max"),
    ]
    mode_names = list(stats)
    max_value = max(
        (float(s[key]) for s in stats.values() for key, _ in metrics), default=100.0
    )
    y_top = _nice_ceil(max(max_value * 1.1, 100.0))
    plot_w = BAR_W - PAD_L - PAD_R
    plot_h = BAR_H - PAD_T - PAD_B
    group_w = plot_w / len(metrics)
    bar_w = min(46.0, (group_w - 24) / max(1, len(mode_names)))

    parts: list[str] = []
    for grid in range(0, int(y_top) + 1, 25):
        yy = PAD_T + plot_h - grid / y_top * plot_h
        parts.append(
            f'<line x1="{PAD_L}" y1="{yy:.1f}" x2="{BAR_W - PAD_R}" y2="{yy:.1f}" '
            f'stroke="#d0d7de"/>'
            f'<text x="{PAD_L - 6}" y="{yy:.1f}" text-anchor="end" font-size="12" '
            f'fill="#57606a">{grid}</text>'
        )
    parts.append(
        f'<text x="{PAD_L - 36}" y="{PAD_T + plot_h / 2:.0f}" font-size="12" '
        f'fill="#57606a" text-anchor="middle" '
        f'transform="rotate(-90 {PAD_L - 36} {PAD_T + plot_h / 2:.0f})">CPU %</text>'
    )
    for g_idx, (key, label) in enumerate(metrics):
        group_x = PAD_L + g_idx * group_w
        parts.append(
            f'<text x="{group_x + group_w / 2:.0f}" y="{BAR_H - 8}" '
            f'text-anchor="middle" font-size="12" fill="#1f2328">{label}</text>'
        )
        for m_idx, mode in enumerate(mode_names):
            value = float(stats[mode][key])
            color = MODE_COLORS[m_idx % len(MODE_COLORS)]
            bar_x = group_x + 12 + m_idx * (bar_w + 6)
            bar_h = value / y_top * plot_h
            parts.append(
                f'<rect x="{bar_x:.1f}" y="{PAD_T + plot_h - bar_h:.1f}" '
                f'width="{bar_w:.1f}" height="{bar_h:.1f}" fill="{color}" '
                f'rx="2"/>'
                f'<text x="{bar_x + bar_w / 2:.1f}" y="{PAD_T + plot_h - bar_h - 4:.1f}" '
                f'text-anchor="middle" font-size="12" fill="#1f2328">'
                f"{value:.1f}</text>"
            )
    legend_x = PAD_L
    for m_idx, mode in enumerate(mode_names):
        color = MODE_COLORS[m_idx % len(MODE_COLORS)]
        parts.append(
            f'<rect x="{legend_x}" y="{BAR_H + 4}" width="14" height="4" '
            f'fill="{color}"/>'
            f'<text x="{legend_x + 20}" y="{BAR_H + 9}" font-size="12" '
            f'fill="#1f2328">{_mode_label(mode)}</text>'
        )
        legend_x += 190
    return (
        f'<svg width="100%" height="{BAR_H + 22}" '
        f'viewBox="0 0 {BAR_W} {BAR_H + 22}">{"".join(parts)}</svg>'
    )


def _stats_rows(stats: dict[str, dict[str, Any]]) -> str:
    def mb(value: Any) -> str:
        return f"{float(value) / (1024 * 1024):.1f}"

    rows = []
    for mode, s in stats.items():
        stall_text = (
            "、".join(f"{st['window']:.0f}s@{st['cpu']:.1f}%" for st in s["stalls"])
            or "无"
        )
        rows.append(
            "<tr>"
            f"<td>{_mode_label(mode)}</td>"
            f"<td>{s['elapsed_seconds']:.0f}s</td>"
            f"<td>{s['turns']}</td>"
            f"<td>{s['turns_per_second']:.1f}</td>"
            f"<td>{s['cpu_avg_percent']:.1f}</td>"
            f"<td>{s['cpu_dense_avg_percent']:.1f}</td>"
            f"<td>{s['cpu_p50_percent']:.1f}</td>"
            f"<td>{s['cpu_p95_percent']:.1f}</td>"
            f"<td>{s['cpu_max_percent']:.1f}</td>"
            f"<td>{mb(s['private_start_bytes'])} → {mb(s['private_end_bytes'])}</td>"
            f"<td>{stall_text}</td>"
            "</tr>"
        )
    return "\n".join(rows)


def _verdict(stats: dict[str, dict[str, Any]]) -> str:
    """The mode-cost verdict comes from the dense-window stats: an env stall
    is half of one mode's wall clock and would otherwise decide a comparison
    it knows nothing about."""
    if len(stats) < 2:
        return "本次只有一个模式，无对比。"
    names = list(stats)
    base, other = stats[names[0]], stats[names[1]]
    avg = other["cpu_dense_avg_percent"] - base["cpu_dense_avg_percent"]
    p50 = other["cpu_p50_percent"] - base["cpu_p50_percent"]
    p95 = other["cpu_p95_percent"] - base["cpu_p95_percent"]
    base_label, other_label = _mode_label(names[0]), _mode_label(names[1])
    if abs(avg) <= NOISE_PERCENT_POINTS and abs(p95) <= NOISE_PERCENT_POINTS:
        return (
            f"结论：两个模式的 CPU 占用无实质差别（{other_label} 相对 {base_label}："
            f"密集平均 {avg:+.1f} 个百分点，p95 {p95:+.1f} 个百分点，"
            f"均在 ±{NOISE_PERCENT_POINTS:.0f} 个百分点噪声带内；环境停顿已剔除）。"
        )
    higher = other_label if avg > 0 else base_label
    lower = base_label if avg > 0 else other_label
    return (
        f"结论：{higher} 的 CPU 占用更高 —— {other_label} 相对 {base_label}："
        f"密集平均 {avg:+.1f} 个百分点，p50 {p50:+.1f}，p95 {p95:+.1f}（"
        f"{lower} 相应更低；环境停顿已剔除）。"
    )


def render_report(run: dict[str, Any]) -> str:
    summary = run["summary"]
    interval = float(summary.get("interval_seconds", 10))
    duration = float(summary.get("duration_seconds_per_mode", 0))
    duration_text = (
        f"{duration:.0f} 秒" if duration < 120 else f"{duration / 60:.0f} 分钟"
    )
    stats = {
        mode: mode_stats(mode, samples, interval)
        for mode, samples in run["samples"].items()
    }
    series = {mode: s["windows"] for mode, s in stats.items()}
    return f"""<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>CPU 占用率报告 — 长对话分模式对比</title>
<style>
  body {{ font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 2rem;
         color: #1f2328; max-width: 840px; }}
  h1 {{ font-size: 1.5rem; }}
  h2 {{ font-size: 1.1rem; margin-top: 2rem; }}
  .meta {{ color: #57606a; }}
  .verdict {{ background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 8px;
              padding: 0.8rem 1.2rem; margin-top: 1.5rem; }}
  table {{ border-collapse: collapse; margin-top: 1rem; font-size: 0.92rem; }}
  th, td {{ border: 1px solid #d0d7de; padding: 0.35rem 0.8rem; text-align: right; }}
  th {{ background: #f6f8fa; text-align: left; }}
  th:first-child, td:first-child {{ text-align: left; }}
  svg {{ background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; }}
  .note {{ color: #57606a; font-size: 0.88rem; margin-top: 0.4rem; }}
</style>
</head>
<body>
<h1>CPU 占用率报告 — 长对话分模式对比</h1>
<p class="meta">
  每模式一段 {duration_text} 长对话（脚本模型密集驱动，每 turn 读文件 + 流式回复，两模式脚本完全相同），
  每 {interval:.0f} 秒采样一次进程 CPU。CPU% 未按核数归一：100 = 单核满载。
</p>
<div class="verdict">{_verdict(stats)}</div>
<h2>CPU 时间线（各模式叠加）</h2>
{_line_chart(series, interval)}
<p class="note">两条曲线几乎完全重合时，这正是结论本身：两个模式的 CPU 占用在全程上高度一致（虚线模式仅在局部抖动处露出）。</p>
<h2>占用率分布（密集平均 / p50 / p95 / 峰值，密集窗口）</h2>
{_bar_chart(stats)}
<h2>明细</h2>
<table>
<tr><th>模式</th><th>实际时长</th><th>turns</th><th>turns/s（密集中位）</th>
    <th>加权平均%（含停顿）</th><th>密集平均%</th><th>p50%</th><th>p95%</th><th>峰值%</th>
    <th>私有内存 (MB)</th><th>停顿窗口</th></tr>
{_stats_rows(stats)}
</table>
<p class="note">
  停顿窗口 = 相邻采样间隔超过 {STALL_FACTOR:.0f}× 采样间隔且 CPU 掉到接近 0 的时段：
  turn 循环阻塞在等待（IO/环境抖动）而非计算，按 cairnly-testkit 的归因惯例记为环境异常。
  密集窗口 = 剔除停顿窗口后的采样区间，密集平均 / p50 / p95 / 峰值 / turns/s 均基于该口径，加权平均仍如实计入全程。
  采样间隔可通过 CAIRNLY_CPU_SAMPLE_INTERVAL 配置（1–60 秒，默认 10）。
</p>
</body>
</html>
"""


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Render a CPU-engagement profile run as a self-contained HTML report."
    )
    parser.add_argument(
        "--report-dir", required=True, help="the profile test's CAIRNLY_CPU_REPORT_DIR"
    )
    parser.add_argument(
        "--out", default=None, help="output html (default <report-dir>/cpu-engagement-report.html)"
    )
    args = parser.parse_args(argv)

    report_dir = Path(args.report_dir)
    run = _load_run(report_dir)
    out = Path(args.out) if args.out else report_dir / "cpu-engagement-report.html"
    out.write_text(render_report(run), encoding="utf-8")
    print("report:", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
