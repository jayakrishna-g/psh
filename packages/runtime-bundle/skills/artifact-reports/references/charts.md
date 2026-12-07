# Charts on a page

The rules every chart follows (compared to what, the right chart, honest
scales, direct labels, colour with a job) are in artifact-base's charts
reference: read it first. This page is how to draw one in a report.

## Inline SVG or Chart.js

**Inline SVG** for a simple chart (a few bars, one or two lines, a
sparkline): full control over labels and colours, prints sharply, no script.
Use the page's CSS variables for colours (`style="fill: var(--accent)"`) so
dark mode works, and `<text>` in the page font for every label.

**Chart.js** for more data or more series, from
`https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.5.1/chart.umd.min.js`.
Its colours are JavaScript values, so read them from the page's CSS variables
when the page loads, and turn animation off so it prints and is checked in
its final state:

```html
<figure>
  <div style="position: relative; height: 320px"><canvas id="returns" role="img" aria-label="Monthly return rate, June to September: 6.1%, 5.8%, 4.2%, 4.0%"></canvas></div>
  <figcaption>Returns fell after the new packaging shipped in August. Source: returns_q3.csv, June–September 2026.</figcaption>
</figure>
<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.5.1/chart.umd.min.js"></script>
<script>
  // A block of its own, so these names cannot clash with another figure's script.
  {
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    const font = getComputedStyle(document.body).fontFamily;
    // Labels a step below the body text, so the chart follows the page's type scale.
    const small = Math.round(parseFloat(getComputedStyle(document.body).fontSize) * 0.8);
    const pct = new Intl.NumberFormat(document.documentElement.lang || undefined, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const months = ['Jun', 'Jul', 'Aug', 'Sep'];
    const rate = [0.061, 0.058, 0.042, 0.040];
    // Values on the bars instead of an axis the reader has to read across.
    const valueLabels = {
      id: 'valueLabels',
      afterDatasetsDraw(chart) {
        const { ctx } = chart;
        ctx.save();
        ctx.fillStyle = v('--ink');
        ctx.font = `600 ${small}px ${font}`;
        ctx.textAlign = 'center';
        chart.getDatasetMeta(0).data.forEach((bar, i) => ctx.fillText(pct.format(rate[i]), bar.x, bar.y - 6));
        ctx.restore();
      },
    };
    new Chart(document.getElementById('returns'), {
      type: 'bar',
      data: { labels: months, datasets: [{ data: rate, backgroundColor: months.map((m) => (m === 'Aug' || m === 'Sep' ? v('--accent') : v('--line'))) }] },
      options: {
        animation: false,
        maintainAspectRatio: false,
        layout: { padding: { top: 24 } },
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: {
          y: { beginAtZero: true, display: false },
          x: { grid: { display: false }, border: { display: false }, ticks: { color: v('--muted'), font: { family: font, size: small } } },
        },
      },
      plugins: [valueLabels],
    });
  }
</script>
```

- The canvas sits in a box with a fixed height; `maintainAspectRatio: false`
  lets it fill that box.
- `aria-label` on the canvas carries the numbers for people who cannot see
  it; no value lives only in a tooltip.
