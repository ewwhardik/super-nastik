/*!
 * nastik-logo.js
 * ---------------------------------------------------------------
 * Self-contained, drop-in animated logo component for Nastik AI.
 *
 * WHAT THIS IS
 *   A single JavaScript file that defines a custom HTML element:
 *       <nastik-logo></nastik-logo>
 *   It points at the exact source logo (pixel-identical artwork,
 *   served as logo-320.webp with a logo-320.png fallback) and
 *   animates it using layered CSS transforms + an SVG liquid-
 *   chrome displacement filter, all inside a Shadow DOM so it can
 *   NEVER collide with the host site's CSS or JS.
 *
 * HOW TO INSTALL (for a human or an agent)
 *   1. Copy this single file into the site's asset folder, e.g.
 *        /assets/js/nastik-logo.js
 *   2. Add one script tag, anywhere before it's used:
 *        <script src="/assets/js/nastik-logo.js" defer></script>
 *   3. Place the element anywhere in the page markup:
 *        <nastik-logo size="64"></nastik-logo>
 *   That's it. No build step, no bundler, no dependencies.
 *
 * ATTRIBUTES (all optional)
 *   size            px, default 160.                  e.g. size="48"
 *   speed           relative multiplier, default 1.    e.g. speed="1.5"
 *   state           "idle" | "active", default "idle".
 *                     "active" = faster / brighter, use for a
 *                     loading / thinking indicator.
 *   reduced-motion  "auto" (default, respects OS setting) | "off" | "on"
 *   shimmer         "on" (default) | "off"  — toggles the liquid
 *                     chrome light-warp filter (a bit heavier on
 *                     the GPU; safe to turn off for many small
 *                     instances on one page, e.g. a list of cards).
 *   label           accessible name, default "Nastik AI".
 *
 * JS API
 *   const logo = document.querySelector('nastik-logo');
 *   logo.play();                 // resume animation
 *   logo.pause();                // freeze on current frame
 *   logo.setState('active');     // 'idle' | 'active'
 *   logo.setSpeed(2);            // any positive number
 *
 * ACCESSIBILITY
 *   - Rendered with role="img" and an aria-label (see `label`
 *     attribute) so screen readers announce it sensibly instead
 *     of silence or raw markup.
 *   - Automatically respects prefers-reduced-motion: reduce by
 *     freezing to a static frame unless reduced-motion="on" is
 *     explicitly forced off by the site owner.
 *
 * PERFORMANCE NOTES
 *   - All animation is GPU-accelerated CSS (transform/opacity) plus
 *     one SVG feTurbulence/feDisplacementMap filter for the chrome
 *     shimmer. If you're placing many instances on one screen
 *     (e.g. a grid of 20 logos), set shimmer="off" on all but the
 *     hero instance to keep things smooth.
 *   - The image is referenced once as a JS constant and reused across
 *     every instance on the page, so the browser fetches and decodes
 *     it a single time and serves the rest from cache.
 *   - Animation is paused automatically while the tab is hidden, so
 *     background tabs cost nothing.
 * ---------------------------------------------------------------
 */
(function () {
  'use strict';

  if (customElements.get('nastik-logo')) return;

  // The mark is loaded as a real image file rather than a ~1.9 MB inline
  // base64 data URI. Identical pixels, one cached HTTP request, and this
  // script now parses in well under a millisecond.
  const LOGO_BASE = (function () {
    const here = (document.currentScript && document.currentScript.src) || '';
    try { return new URL('.', here).href; } catch (e) { return ''; }
  })();
  const SUPPORTS_WEBP = (function () {
    try {
      return document.createElement('canvas').toDataURL('image/webp').indexOf('data:image/webp') === 0;
    } catch (e) {
      return false;
    }
  })();
  const LOGO_DATA_URI = LOGO_BASE + (SUPPORTS_WEBP ? 'logo-320.webp' : 'logo-320.png');

  // Every connected instance, so animation can be suspended while the tab is
  // in the background. A hidden tab should not be burning GPU on a spinner.
  const LIVE_INSTANCES = new Set();
  document.addEventListener('visibilitychange', function () {
    const hidden = document.hidden;
    LIVE_INSTANCES.forEach(function (instance) {
      if (hidden) instance.dataset.tabHidden = '';
      else delete instance.dataset.tabHidden;
    });
  });

  const TEMPLATE = document.createElement('template');
  TEMPLATE.innerHTML = `
    <style>
      :host {
        display: inline-block;
        width: var(--nastik-size, 160px);
        height: var(--nastik-size, 160px);
        line-height: 0;
        contain: layout paint;
      }
      .scene {
        width: 100%;
        height: 100%;
        perspective: 1400px;
      }
      .stage {
        position: relative;
        width: 100%;
        height: 100%;
        transform-style: preserve-3d;
        animation: nastik-tumble calc(10s / var(--nastik-speed, 1)) ease-in-out infinite;
      }
      .layer {
        position: absolute;
        inset: 0;
        background-image: var(--nastik-logo-uri);
        background-size: 100% 100%;
        background-repeat: no-repeat;
        background-position: center;
        transform-origin: 50% 50%;
        will-change: transform;
      }
      .layer-outer {
        -webkit-mask-image: radial-gradient(circle at center, transparent 0%, transparent 46%, #000 52%, #000 100%);
                mask-image: radial-gradient(circle at center, transparent 0%, transparent 46%, #000 52%, #000 100%);
        animation:
          nastik-spin-cw calc(14s / var(--nastik-speed, 1)) linear infinite,
          nastik-breathe calc(3.2s / var(--nastik-speed, 1)) ease-in-out infinite;
        filter: drop-shadow(0 0 calc(var(--nastik-size, 160px) * 0.09) rgba(180,180,190,0.35));
      }
      .layer-mid {
        -webkit-mask-image: radial-gradient(circle at center, transparent 0%, transparent 20%, #000 26%, #000 50%, transparent 56%, transparent 100%);
                mask-image: radial-gradient(circle at center, transparent 0%, transparent 20%, #000 26%, #000 50%, transparent 56%, transparent 100%);
        animation:
          nastik-spin-ccw calc(9s / var(--nastik-speed, 1)) linear infinite,
          nastik-breathe calc(3.2s / var(--nastik-speed, 1)) ease-in-out infinite reverse;
      }
      .layer-inner {
        -webkit-mask-image: radial-gradient(circle at center, #000 0%, #000 22%, transparent 30%, transparent 100%);
                mask-image: radial-gradient(circle at center, #000 0%, #000 22%, transparent 30%, transparent 100%);
        animation:
          nastik-spin-cw calc(5s / var(--nastik-speed, 1)) linear infinite,
          nastik-pulse-core calc(2.4s / var(--nastik-speed, 1)) ease-in-out infinite;
        filter: drop-shadow(0 0 calc(var(--nastik-size, 160px) * 0.06) rgba(255,255,255,0.5));
      }
      .sweep {
        position: absolute;
        inset: -20%;
        background: conic-gradient(
          from 0deg,
          transparent 0deg, transparent 70deg,
          rgba(255,255,255,0.9) 90deg,
          transparent 110deg, transparent 360deg
        );
        -webkit-mask-image: var(--nastik-logo-uri);
                mask-image: var(--nastik-logo-uri);
        -webkit-mask-size: 60% 60%;
                mask-size: 60% 60%;
        -webkit-mask-repeat: no-repeat;
                mask-repeat: no-repeat;
        -webkit-mask-position: center;
                mask-position: center;
        mix-blend-mode: screen;
        animation: nastik-sweep-rotate calc(3.6s / var(--nastik-speed, 1)) linear infinite;
        pointer-events: none;
      }
      .shimmer {
        filter: url(#nastik-liquid-chrome);
      }
      .glow {
        position: absolute;
        inset: 8%;
        border-radius: 50%;
        background: radial-gradient(circle, rgba(200,200,210,0.28) 0%, rgba(255,255,255,0) 70%);
        animation: nastik-pulse calc(3s / var(--nastik-speed, 1)) ease-in-out infinite;
        z-index: -1;
      }

      @keyframes nastik-tumble {
        0%   { transform: rotateX(0deg)  rotateY(0deg); }
        25%  { transform: rotateX(6deg)  rotateY(-8deg); }
        50%  { transform: rotateX(-4deg) rotateY(6deg); }
        75%  { transform: rotateX(5deg)  rotateY(9deg); }
        100% { transform: rotateX(0deg)  rotateY(0deg); }
      }
      @keyframes nastik-spin-cw  { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      @keyframes nastik-spin-ccw { from { transform: rotate(0deg); } to { transform: rotate(-360deg); } }
      @keyframes nastik-breathe {
        0%, 100% { transform: scale(1); }
        50%      { transform: scale(1.045); }
      }
      @keyframes nastik-pulse-core {
        0%, 100% { transform: scale(0.92); opacity: 0.92; }
        50%      { transform: scale(1.12); opacity: 1; }
      }
      @keyframes nastik-sweep-rotate { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      @keyframes nastik-pulse {
        0%, 100% { transform: scale(0.9); opacity: 0.5; }
        50%      { transform: scale(1.08); opacity: 1; }
      }

      /* Active / "thinking" state: faster + brighter */
      :host([data-state="active"]) .stage { animation-duration: calc(6s / var(--nastik-speed, 1)); }
      :host([data-state="active"]) .glow { animation-duration: calc(1.4s / var(--nastik-speed, 1)); }

      /* Respect reduced motion by default */
      @media (prefers-reduced-motion: reduce) {
        :host(:not([data-force-motion="on"])) .stage,
        :host(:not([data-force-motion="on"])) .layer,
        :host(:not([data-force-motion="on"])) .sweep,
        :host(:not([data-force-motion="on"])) .glow {
          animation: none !important;
        }
      }
      :host([data-force-motion="off"]) .stage,
      :host([data-force-motion="off"]) .layer,
      :host([data-force-motion="off"]) .sweep,
      :host([data-force-motion="off"]) .glow {
        animation: none !important;
      }
      :host([data-paused]) .stage,
      :host([data-paused]) .layer,
      :host([data-paused]) .sweep,
      :host([data-paused]) .glow,
      :host([data-tab-hidden]) .stage,
      :host([data-tab-hidden]) .layer,
      :host([data-tab-hidden]) .sweep,
      :host([data-tab-hidden]) .glow {
        animation-play-state: paused !important;
      }
    </style>

    <div class="scene">
      <div class="stage">
        <div class="glow"></div>
        <div class="layer layer-outer"></div>
        <div class="layer layer-mid"></div>
        <div class="layer layer-inner"></div>
        <div class="sweep"></div>
      </div>
    </div>

    <svg width="0" height="0" style="position:absolute;overflow:hidden">
      <filter id="nastik-liquid-chrome" x="-20%" y="-20%" width="140%" height="140%">
        <feTurbulence id="nastik-turb" type="fractalNoise" baseFrequency="0.012 0.018" numOctaves="2" seed="7" result="noise">
          <animate attributeName="baseFrequency"
                    dur="9s"
                    values="0.010 0.016;0.016 0.010;0.010 0.016"
                    repeatCount="indefinite" />
        </feTurbulence>
        <feDisplacementMap in="SourceGraphic" in2="noise" scale="6" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </svg>
  `;

  class NastikLogo extends HTMLElement {
    static get observedAttributes() {
      return ['size', 'speed', 'state', 'reduced-motion', 'shimmer', 'label'];
    }

    constructor() {
      super();
      const shadow = this.attachShadow({ mode: 'open' });
      shadow.appendChild(TEMPLATE.content.cloneNode(true));
      this.style.setProperty('--nastik-logo-uri', `url('${LOGO_DATA_URI}')`);
    }

    connectedCallback() {
      this.setAttribute('role', 'img');
      LIVE_INSTANCES.add(this);
      if (document.hidden) this.dataset.tabHidden = '';
      this._syncAll();
    }

    disconnectedCallback() {
      // A streaming indicator is often torn out of the DOM mid-animation.
      // Without this, its 200 ms speed-ramp interval would keep firing on a
      // detached node for the rest of the session.
      LIVE_INSTANCES.delete(this);
      this._stopAcceleration();
    }

    attributeChangedCallback() {
      this._syncAll();
    }

    _syncAll() {
      const size = this.getAttribute('size');
      this.style.setProperty('--nastik-size', (size ? parseFloat(size) : 160) + 'px');

      const speed = this.getAttribute('speed');
      const baseSpeed = Math.max(0.1, speed ? parseFloat(speed) : 1);
      this._baseSpeed = Number.isFinite(baseSpeed) ? baseSpeed : 1;

      const state = this.getAttribute('state') === 'active' ? 'active' : 'idle';
      this.dataset.state = state;
      if (state === 'active') this._startAcceleration();
      else this._stopAcceleration();

      const rm = this.getAttribute('reduced-motion');
      if (rm === 'on') this.dataset.forceMotion = 'off';
      else if (rm === 'off') this.dataset.forceMotion = 'on';
      else delete this.dataset.forceMotion;

      const shimmerOn = this.getAttribute('shimmer') !== 'off';
      const stage = this.shadowRoot.querySelector('.stage');
      if (stage) stage.classList.toggle('shimmer', shimmerOn);

      const label = this.getAttribute('label') || 'Nastik AI';
      this.setAttribute('aria-label', label);
    }

    _startAcceleration() {
      if (this._speedTimer) return;
      this._activeStartedAt = performance.now();
      const updateSpeed = () => {
        const elapsed = (performance.now() - this._activeStartedAt) / 1000;
        const ramp = Math.min(2.25, 1 + elapsed / 10);
        this.style.setProperty('--nastik-speed', (this._baseSpeed * ramp).toFixed(3));
      };
      updateSpeed();
      this._speedTimer = setInterval(updateSpeed, 200);
    }

    _stopAcceleration() {
      if (this._speedTimer) clearInterval(this._speedTimer);
      this._speedTimer = null;
      this.style.setProperty('--nastik-speed', String(this._baseSpeed || 1));
    }

    play() { delete this.dataset.paused; }
    pause() { this.dataset.paused = ''; }
    setState(state) { this.setAttribute('state', state === 'active' ? 'active' : 'idle'); }
    setSpeed(multiplier) { this.setAttribute('speed', String(multiplier)); }
  }

  customElements.define('nastik-logo', NastikLogo);
})();
