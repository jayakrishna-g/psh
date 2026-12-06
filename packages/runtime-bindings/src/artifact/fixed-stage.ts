/**
 * The fixed-size stage slides and posters draw on: content is laid out at its
 * real pixel size (a 1920×1080 slide, a 1240×1754 A4 poster) and scaled to fit
 * the frame, so it looks the same at any window size and exports at full size.
 *
 * Plain JavaScript that runs inside the sandbox page, after `React` is in
 * scope; it defines `Stage`.
 */
export const FIXED_STAGE_SCRIPT = `
  const h = React.createElement;
  function Stage({ width, height, children, padding = 24 }) {
    const frame = React.useRef(null);
    const [scale, setScale] = React.useState(0);
    React.useLayoutEffect(() => {
      const element = frame.current;
      const measure = () => {
        const box = element.getBoundingClientRect();
        setScale(Math.max(0.05, Math.min((box.width - padding * 2) / width, (box.height - padding * 2) / height)));
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }, [width, height, padding]);
    return h('div', { ref: frame, className: 'cairnly-stage' },
      h('div', { className: 'cairnly-stage-box', style: { width: width * scale, height: height * scale } },
        h('div', { className: 'cairnly-canvas', style: { width, height, transform: 'scale(' + scale + ')' } }, children)));
  }
`;

export const FIXED_STAGE_STYLE = `
  html, body, #root { height: 100%; overflow: hidden; }
  .cairnly-stage { position: relative; flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; }
  .cairnly-stage-box { position: relative; flex: none; box-shadow: var(--cairnly-stage-shadow, 0 10px 40px rgb(0 0 0 / 0.35)); }
  .cairnly-canvas { position: absolute; left: 0; top: 0; transform-origin: 0 0; overflow: hidden; background: #fff; }
`;
