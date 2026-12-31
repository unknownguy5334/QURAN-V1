import React, { useState } from 'react';
import {
  ANIMATION_OPTIONS,
  BENCHMARK_4_3_SETTINGS,
  COLOR_FILTER_OPTIONS,
  DEFAULT_RENDER_SETTINGS,
  GLOW_COLOR_OPTIONS,
  STYLE_PRESETS,
  TEXT_COLOR_OPTIONS,
  isBlackBackgroundMode,
  type BackgroundMode,
  type CameraMotionType,
  type EnglishCaseMode,
  type EnglishColorMode,
  type EnglishFontStyle,
  type ExitAnimationType,
  type PresetCategory,
  type RenderSettings,
  type ScrimMode,
  type TextBackdropMode,
  type VerseRefPosition,
} from '../types';
import { computeEffectiveMotionDistance, settingsEqual } from '../lib/fxMath';

export type StudioInspectorTab = 'presets' | 'color' | 'fx' | 'type' | 'motion';

interface StudioInspectorProps {
  settings: RenderSettings;
  backgroundMode: BackgroundMode;
  onChangeSettings: (next: RenderSettings) => void;
  onChangeBackgroundMode: (mode: BackgroundMode) => void;
  onReplayAnimation: () => void;
  onTestEnterExit?: () => void;
}

const TABS: Array<{ id: StudioInspectorTab; label: string }> = [
  { id: 'presets', label: 'Presets' },
  { id: 'color', label: 'Color' },
  { id: 'fx', label: 'Retro & FX' },
  { id: 'type', label: 'Text & Type' },
  { id: 'motion', label: 'Motion' },
];

export function StudioInspector({
  settings,
  backgroundMode,
  onChangeSettings,
  onChangeBackgroundMode,
  onReplayAnimation,
  onTestEnterExit,
}: StudioInspectorProps) {
  const [activeTab, setActiveTab] = useState<StudioInspectorTab>('presets');
  const [presetCategory, setPresetCategory] = useState<'all' | PresetCategory>('all');

  function updateField<K extends keyof RenderSettings>(key: K, value: RenderSettings[K]) {
    onChangeSettings({ ...settings, [key]: value });
  }

  const warmthDisplay =
    Math.abs(settings.videoWarmth) < 0.01
      ? 'Neutral'
      : settings.videoWarmth > 0
        ? `+${Math.round(settings.videoWarmth * 100)} Warm`
        : `${Math.round(settings.videoWarmth * 100)} Cool`;

  const tintDisplay =
    Math.abs(settings.videoTint) < 0.01
      ? 'Neutral'
      : settings.videoTint > 0
        ? `+${Math.round(settings.videoTint * 100)} Magenta`
        : `${Math.round(settings.videoTint * 100)} Green`;

  const motionUsesDistance = settings.animationType !== 'instant' && settings.animationType !== 'fade';
  const effectiveMotionPx = computeEffectiveMotionDistance(settings.animationType, settings.motionDistancePx);

  return (
    <div className="studio-inspector">
      <div className="studio-inspector-tabs" role="tablist" aria-label="Studio editing categories">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`studio-tab-btn ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'presets' && (
        <div className="studio-panel-section" role="tabpanel" aria-label="Presets">
          <div className="studio-panel-head">
            <span>CURATED REEL LOOKS</span>
            <button
              type="button"
              className="studio-reset-btn"
              onClick={() => onChangeSettings({ ...DEFAULT_RENDER_SETTINGS })}
            >
              Reset defaults
            </button>
          </div>

          <div className="studio-preset-filters" role="tablist" aria-label="Filter presets by mood">
            {(
              [
                { id: 'all', label: `All (${STYLE_PRESETS.length})` },
                { id: 'moody', label: `Moody (${STYLE_PRESETS.filter((p) => p.category === 'moody').length})` },
                { id: 'dreamy', label: `Dreamy (${STYLE_PRESETS.filter((p) => p.category === 'dreamy').length})` },
                { id: 'film', label: `Film (${STYLE_PRESETS.filter((p) => p.category === 'film').length})` },
                { id: 'editorial', label: `Editorial (${STYLE_PRESETS.filter((p) => p.category === 'editorial').length})` },
                { id: 'custom', label: `Custom (${STYLE_PRESETS.filter((p) => p.category === 'custom').length})` },
              ] as Array<{ id: 'all' | PresetCategory; label: string }>
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={presetCategory === cat.id}
                className={`studio-preset-filter-btn ${presetCategory === cat.id ? 'active' : ''}`}
                onClick={() => setPresetCategory(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>

          <div className="studio-preset-grid">
            {STYLE_PRESETS.filter((preset) => presetCategory === 'all' || preset.category === presetCategory).map((preset) => {
              const selected = settingsEqual(settings, preset.settings);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`studio-preset-card ${selected ? 'active' : ''}`}
                  onClick={() => {
                    onChangeSettings({ ...preset.settings });
                    onReplayAnimation();
                  }}
                >
                  <span className="studio-preset-swatch" style={{ background: preset.swatch }} aria-hidden="true" />
                  <span className="studio-preset-copy">
                    <strong>{preset.label}</strong>
                    <small>{preset.tagline}</small>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="studio-bg-row">
            <span>Canvas Background</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="Studio background mode">
              <button
                type="button"
                role="radio"
                aria-checked={backgroundMode === 'original'}
                className={backgroundMode === 'original' ? 'active' : ''}
                onClick={() => {
                  onChangeBackgroundMode('original');
                  onChangeSettings({ ...settings, animationType: 'fade', exitAnimation: 'fade-only', transitionSeconds: 0.46, motionDistancePx: 0 });
                }}
              >
                Original
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={backgroundMode === 'black'}
                className={backgroundMode === 'black' ? 'active' : ''}
                onClick={() => {
                  onChangeBackgroundMode('black');
                  onChangeSettings({ ...settings, animationType: 'fade', exitAnimation: 'fade-only', transitionSeconds: 0.46, motionDistancePx: 0 });
                }}
              >
                Black 9:16
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={backgroundMode === 'black-4-3'}
                className={backgroundMode === 'black-4-3' ? 'active' : ''}
                onClick={() => {
                  onChangeBackgroundMode('black-4-3');
                  onChangeSettings({ ...BENCHMARK_4_3_SETTINGS });
                }}
              >
                Black 4:3
              </button>
            </div>
          </div>

          <div className="studio-bg-row">
            <span>English Translation</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showEnglish}
              aria-label="Show English Translation"
              className={`studio-toggle-btn ${settings.showEnglish ? 'on' : ''}`}
              onClick={() => updateField('showEnglish', !settings.showEnglish)}
            >
              <span className="studio-toggle-knob" />
              <span>{settings.showEnglish ? 'Shown' : 'Arabic Only'}</span>
            </button>
          </div>

          <div className="studio-bg-row">
            <span>Ayah End Medallion (۝)</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showAyahNumber}
              aria-label="Show Ayah End Medallion"
              className={`studio-toggle-btn ${settings.showAyahNumber ? 'on' : ''}`}
              onClick={() => updateField('showAyahNumber', !settings.showAyahNumber)}
            >
              <span className="studio-toggle-knob" />
              <span>{settings.showAyahNumber ? 'Shown' : 'Hidden'}</span>
            </button>
          </div>
        </div>
      )}

      {activeTab === 'color' && (
        <div className="studio-panel-section" role="tabpanel" aria-label="Color grading">
          <div className="studio-panel-head">
            <span>COLOR FILTER &amp; TONE</span>
            <button
              type="button"
              className="studio-reset-btn"
              onClick={() =>
                onChangeSettings({
                  ...settings,
                  colorFilter: DEFAULT_RENDER_SETTINGS.colorFilter,
                  videoExposure: DEFAULT_RENDER_SETTINGS.videoExposure,
                  videoContrast: DEFAULT_RENDER_SETTINGS.videoContrast,
                  videoFade: DEFAULT_RENDER_SETTINGS.videoFade,
                  videoDimOpacity: DEFAULT_RENDER_SETTINGS.videoDimOpacity,
                  videoSaturation: DEFAULT_RENDER_SETTINGS.videoSaturation,
                  videoWarmth: DEFAULT_RENDER_SETTINGS.videoWarmth,
                  videoTint: DEFAULT_RENDER_SETTINGS.videoTint,
                  videoSharpen: DEFAULT_RENDER_SETTINGS.videoSharpen,
                })
              }
            >
              Reset color
            </button>
          </div>

          <div className="studio-sub-label">Color Grade LUT</div>
          <div className="studio-swatch-row" role="radiogroup" aria-label="Color filter LUT">
            {COLOR_FILTER_OPTIONS.map((opt) => {
              const selected = settings.colorFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={isBlackBackgroundMode(backgroundMode)}
                  className={`studio-swatch-btn ${selected ? 'active' : ''}`}
                  onClick={() => updateField('colorFilter', opt.id)}
                >
                  <span className="studio-swatch-dot" style={{ background: opt.swatch }} />
                  <span className="studio-swatch-name">{opt.label}</span>
                </button>
              );
            })}
          </div>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Background Dimming</span>
              <strong>{Math.round(settings.videoDimOpacity * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={0.85}
              step={0.01}
              value={settings.videoDimOpacity}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoDimOpacity', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Video Exposure</span>
              <strong>{Math.round(settings.videoExposure * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0.30}
              max={1.30}
              step={0.02}
              value={settings.videoExposure}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoExposure', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Video Contrast</span>
              <strong>{settings.videoContrast.toFixed(2)}×</strong>
            </div>
            <input
              type="range"
              min={0.70}
              max={1.50}
              step={0.02}
              value={settings.videoContrast}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoContrast', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Film Fade (Lifted Blacks)</span>
              <strong>{Math.round(settings.videoFade * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={0.45}
              step={0.01}
              value={settings.videoFade}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoFade', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Color Saturation</span>
              <strong>{Math.round(settings.videoSaturation * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.80}
              step={0.05}
              value={settings.videoSaturation}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoSaturation', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Temperature (Warm / Cool)</span>
              <strong>{warmthDisplay}</strong>
            </div>
            <input
              type="range"
              min={-0.50}
              max={0.50}
              step={0.02}
              value={settings.videoWarmth}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoWarmth', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Tint (Green / Magenta)</span>
              <strong>{tintDisplay}</strong>
            </div>
            <input
              type="range"
              min={-0.40}
              max={0.40}
              step={0.02}
              value={settings.videoTint}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoTint', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Detail Sharpen</span>
              <strong>{Math.round(settings.videoSharpen * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.videoSharpen}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('videoSharpen', Number(e.target.value))}
            />
          </label>
        </div>
      )}

      {activeTab === 'fx' && (
        <div className="studio-panel-section" role="tabpanel" aria-label="Retro and Cinematic FX">
          <div className="studio-panel-head">
            <span>RETRO &amp; CINEMATIC FX</span>
            <button
              type="button"
              className="studio-reset-btn"
              onClick={() =>
                onChangeSettings({
                  ...settings,
                  vignetteStrength: 0,
                  filmGrain: 0,
                  dreamGlow: 0,
                  chromaticAberration: 0,
                  vhsScanlines: 0,
                  softFocus: 0,
                  letterboxPct: 0,
                  scrimMode: 'none',
                  scrimStrength: 0.45,
                  cameraMotion: 'none',
                  cameraMotionIntensity: 0.5,
                  mirrorVideo: false,
                })
              }
            >
              Clear FX
            </button>
          </div>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Film Grain (35mm / Super 8)</span>
              <strong>{Math.round(settings.filmGrain * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.filmGrain}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('filmGrain', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Dreamy Halation Bloom</span>
              <strong>{Math.round(settings.dreamGlow * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.dreamGlow}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('dreamGlow', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Chromatic Aberration (RGB Split)</span>
              <strong>{Math.round(settings.chromaticAberration * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.chromaticAberration}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('chromaticAberration', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>VHS Scanlines</span>
              <strong>{Math.round(settings.vhsScanlines * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.vhsScanlines}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('vhsScanlines', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Optical Soft Focus</span>
              <strong>{Math.round(settings.softFocus * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.softFocus}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('softFocus', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Edge Vignette</span>
              <strong>{Math.round(settings.vignetteStrength * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.0}
              step={0.05}
              value={settings.vignetteStrength}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('vignetteStrength', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Cinema Letterbox Bars</span>
              <strong>{settings.letterboxPct === 0 ? 'Off' : `${settings.letterboxPct}%`}</strong>
            </div>
            <input
              type="range"
              min={0}
              max={18}
              step={1}
              value={settings.letterboxPct}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('letterboxPct', Number(e.target.value))}
            />
          </label>

          <div className="studio-bg-row">
            <span>Readability Scrim</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="Readability scrim">
              {(
                [
                  { id: 'none', label: 'Off' },
                  { id: 'center-band', label: 'Band' },
                  { id: 'bottom-gradient', label: 'Bottom' },
                  { id: 'top-bottom', label: 'Frame' },
                ] as Array<{ id: ScrimMode; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.scrimMode === opt.id}
                  disabled={isBlackBackgroundMode(backgroundMode)}
                  className={settings.scrimMode === opt.id ? 'active' : ''}
                  onClick={() => updateField('scrimMode', opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {settings.scrimMode !== 'none' && (
            <label className="studio-slider-row">
              <div className="studio-slider-meta">
                <span>Scrim Density</span>
                <strong>{Math.round(settings.scrimStrength * 100)}%</strong>
              </div>
              <input
                type="range"
                min={0.10}
                max={0.85}
                step={0.05}
                value={settings.scrimStrength}
                disabled={isBlackBackgroundMode(backgroundMode)}
                onChange={(e) => updateField('scrimStrength', Number(e.target.value))}
              />
            </label>
          )}

          <div className="studio-bg-row">
            <span>Camera Motion</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="Camera motion">
              {(
                [
                  { id: 'none', label: 'Static' },
                  { id: 'slow-zoom-in', label: 'Zoom In' },
                  { id: 'slow-zoom-out', label: 'Zoom Out' },
                  { id: 'gentle-pan', label: 'Pan' },
                ] as Array<{ id: CameraMotionType; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.cameraMotion === opt.id}
                  disabled={isBlackBackgroundMode(backgroundMode)}
                  className={settings.cameraMotion === opt.id ? 'active' : ''}
                  onClick={() => updateField('cameraMotion', opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {settings.cameraMotion !== 'none' && (
            <label className="studio-slider-row">
              <div className="studio-slider-meta">
                <span>Camera Motion Strength</span>
                <strong>{Math.round(settings.cameraMotionIntensity * 100)}%</strong>
              </div>
              <input
                type="range"
                min={0.10}
                max={1.0}
                step={0.05}
                value={settings.cameraMotionIntensity}
                disabled={isBlackBackgroundMode(backgroundMode)}
                onChange={(e) => updateField('cameraMotionIntensity', Number(e.target.value))}
              />
            </label>
          )}

          <div className="studio-bg-row">
            <span>Mirror Video (Flip Horizontal)</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.mirrorVideo}
              aria-label="Mirror Video Horizontally"
              disabled={isBlackBackgroundMode(backgroundMode)}
              className={`studio-toggle-btn ${settings.mirrorVideo ? 'on' : ''}`}
              onClick={() => updateField('mirrorVideo', !settings.mirrorVideo)}
            >
              <span className="studio-toggle-knob" />
              <span>{settings.mirrorVideo ? 'Mirrored' : 'Normal'}</span>
            </button>
          </div>
        </div>
      )}

      {activeTab === 'type' && (
        <div className="studio-panel-section" role="tabpanel" aria-label="Typography and Text Style">
          <div className="studio-panel-head">
            <span>TYPOGRAPHY, COLOR &amp; GLOW</span>
          </div>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Arabic Font Size</span>
              <strong>{Math.round(settings.arabicSizeScale * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0.65}
              max={1.50}
              step={0.01}
              value={settings.arabicSizeScale}
              onChange={(e) => updateField('arabicSizeScale', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>English Font Size</span>
              <strong>{Math.round(settings.englishSizeScale * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0.50}
              max={1.45}
              step={0.01}
              value={settings.englishSizeScale}
              disabled={!settings.showEnglish}
              onChange={(e) => updateField('englishSizeScale', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Arabic–English Gap</span>
              <strong>{settings.lineGapPx} px</strong>
            </div>
            <input
              type="range"
              min={2}
              max={48}
              step={1}
              value={settings.lineGapPx}
              disabled={!settings.showEnglish}
              onChange={(e) => updateField('lineGapPx', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Vertical Position</span>
              <strong>{settings.verticalPositionPct}%</strong>
            </div>
            <input
              type="range"
              min={18}
              max={82}
              step={1}
              value={settings.verticalPositionPct}
              onChange={(e) => updateField('verticalPositionPct', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>English Wrap Width</span>
              <strong>{settings.englishMaxWidthPct}%</strong>
            </div>
            <input
              type="range"
              min={44}
              max={94}
              step={1}
              value={settings.englishMaxWidthPct}
              disabled={!settings.showEnglish}
              onChange={(e) => updateField('englishMaxWidthPct', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>English Tracking (Letter Spacing)</span>
              <strong>{settings.englishLetterSpacing.toFixed(1)} px</strong>
            </div>
            <input
              type="range"
              min={-1.0}
              max={4.0}
              step={0.2}
              value={settings.englishLetterSpacing}
              disabled={!settings.showEnglish}
              onChange={(e) => updateField('englishLetterSpacing', Number(e.target.value))}
            />
          </label>

          <div className="studio-bg-row">
            <span>English Font</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="English font style">
              {(['italic', 'regular'] as EnglishFontStyle[]).map((style) => (
                <button
                  key={style}
                  type="button"
                  role="radio"
                  aria-checked={settings.englishFontStyle === style}
                  disabled={!settings.showEnglish}
                  className={settings.englishFontStyle === style ? 'active' : ''}
                  onClick={() => updateField('englishFontStyle', style)}
                >
                  {style === 'italic' ? 'Italic Editorial' : 'Clean Sans'}
                </button>
              ))}
            </div>
          </div>

          <div className="studio-bg-row">
            <span>English Casing</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="English casing">
              {(['original', 'lowercase', 'uppercase'] as EnglishCaseMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={settings.englishCase === mode}
                  disabled={!settings.showEnglish}
                  className={settings.englishCase === mode ? 'active' : ''}
                  onClick={() => updateField('englishCase', mode)}
                >
                  {mode === 'original' ? 'Original' : mode === 'lowercase' ? 'lower' : 'UPPER'}
                </button>
              ))}
            </div>
          </div>

          <div className="studio-sub-label">Arabic / Primary Text Color</div>
          <div className="studio-swatch-row" role="radiogroup" aria-label="Text color">
            {TEXT_COLOR_OPTIONS.map((option) => {
              const selected = settings.textColor.toUpperCase() === option.hex.toUpperCase();
              return (
                <button
                  key={option.hex}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={option.label}
                  className={`studio-swatch-btn ${selected ? 'active' : ''}`}
                  onClick={() => updateField('textColor', option.hex)}
                >
                  <span className="studio-swatch-dot" style={{ background: option.hex }} />
                  <span className="studio-swatch-name">{option.label}</span>
                </button>
              );
            })}
            <label className="studio-color-picker" title="Custom text color">
              <input
                type="color"
                aria-label="Custom text color"
                value={settings.textColor}
                onChange={(e) => updateField('textColor', e.target.value.toUpperCase())}
              />
              <span>Custom</span>
            </label>
          </div>

          <div className="studio-bg-row">
            <span>English Color</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="English color mode">
              {(
                [
                  { id: 'match', label: 'Match' },
                  { id: 'pure-white', label: 'White' },
                  { id: 'muted-silver', label: 'Silver' },
                  { id: 'soft-gold', label: 'Gold' },
                ] as Array<{ id: EnglishColorMode; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.englishColorMode === opt.id}
                  disabled={!settings.showEnglish}
                  className={settings.englishColorMode === opt.id ? 'active' : ''}
                  onClick={() => updateField('englishColorMode', opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Text Opacity</span>
              <strong>{Math.round(settings.textOpacity * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0.50}
              max={1.0}
              step={0.02}
              value={settings.textOpacity}
              onChange={(e) => updateField('textOpacity', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Drop Shadow Strength</span>
              <strong>{Math.round(settings.textShadowStrength * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.80}
              step={0.05}
              value={settings.textShadowStrength}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('textShadowStrength', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Outline Thickness</span>
              <strong>{Math.round(settings.textStrokeWidthScale * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={2.5}
              step={0.1}
              value={settings.textStrokeWidthScale}
              disabled={isBlackBackgroundMode(backgroundMode)}
              onChange={(e) => updateField('textStrokeWidthScale', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Text Glow Aura</span>
              <strong>{Math.round(settings.textGlowStrength * 100)}%</strong>
            </div>
            <input
              type="range"
              min={0}
              max={1.50}
              step={0.05}
              value={settings.textGlowStrength}
              onChange={(e) => updateField('textGlowStrength', Number(e.target.value))}
            />
          </label>

          {settings.textGlowStrength > 0.02 && (
            <div className="studio-bg-row">
              <span>Glow Color</span>
              <div className="studio-swatch-row" role="radiogroup" aria-label="Text glow color">
                {GLOW_COLOR_OPTIONS.map((opt) => {
                  const selected = settings.textGlowColor.toUpperCase() === opt.value.toUpperCase();
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`studio-swatch-btn ${selected ? 'active' : ''}`}
                      onClick={() => updateField('textGlowColor', opt.value)}
                    >
                      <span
                        className="studio-swatch-dot"
                        style={{ background: opt.value === 'auto' ? settings.textColor : opt.previewHex }}
                      />
                      <span className="studio-swatch-name">{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="studio-bg-row">
            <span>Text Backdrop</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="Text backdrop">
              {(
                [
                  { id: 'none', label: 'None' },
                  { id: 'soft-pill', label: 'Soft Pill' },
                  { id: 'glass-card', label: 'Glass Card' },
                ] as Array<{ id: TextBackdropMode; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.textBackdrop === opt.id}
                  className={settings.textBackdrop === opt.id ? 'active' : ''}
                  onClick={() => updateField('textBackdrop', opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {settings.textBackdrop !== 'none' && (
            <label className="studio-slider-row">
              <div className="studio-slider-meta">
                <span>Backdrop Opacity</span>
                <strong>{Math.round(settings.textBackdropOpacity * 100)}%</strong>
              </div>
              <input
                type="range"
                min={0.15}
                max={0.85}
                step={0.03}
                value={settings.textBackdropOpacity}
                onChange={(e) => updateField('textBackdropOpacity', Number(e.target.value))}
              />
            </label>
          )}

          <div className="studio-bg-row">
            <span>Verse Reference Tag</span>
            <select
              aria-label="Verse reference tag position"
              className="studio-inline-select"
              value={settings.verseRefPosition}
              onChange={(e) => updateField('verseRefPosition', e.target.value as VerseRefPosition)}
            >
              <option value="none">Hidden</option>
              <option value="above-arabic">Above Arabic</option>
              <option value="below-english">Below English</option>
              <option value="top-corner">Top Corner</option>
              <option value="bottom-corner">Bottom Corner</option>
            </select>
          </div>

          <div className="studio-bg-row">
            <label htmlFor="studio-watermark-input">Creator Watermark</label>
            <input
              id="studio-watermark-input"
              type="text"
              maxLength={32}
              placeholder="@handle (optional)"
              className="studio-inline-input"
              value={settings.watermarkText}
              onChange={(e) => updateField('watermarkText', e.target.value)}
            />
          </div>

          {settings.watermarkText.trim() && (
            <label className="studio-slider-row">
              <div className="studio-slider-meta">
                <span>Watermark Opacity</span>
                <strong>{Math.round(settings.watermarkOpacity * 100)}%</strong>
              </div>
              <input
                type="range"
                min={0.15}
                max={0.90}
                step={0.05}
                value={settings.watermarkOpacity}
                onChange={(e) => updateField('watermarkOpacity', Number(e.target.value))}
              />
            </label>
          )}
        </div>
      )}

      {activeTab === 'motion' && (
        <div className="studio-panel-section" role="tabpanel" aria-label="Verse Animations">
          <div className="studio-panel-head">
            <span>ENTRANCE &amp; EXIT ANIMATION</span>
            {onTestEnterExit && (
              <button
                type="button"
                className="studio-reset-btn"
                onClick={onTestEnterExit}
              >
                Test Enter &amp; Exit
              </button>
            )}
          </div>

          <div className="studio-anim-grid" role="radiogroup" aria-label="Verse animation style">
            {ANIMATION_OPTIONS.map((opt) => {
              const selected = settings.animationType === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`studio-anim-btn ${selected ? 'active' : ''}`}
                  onClick={() => {
                    if (opt.id === 'smooth-motion') {
                      onChangeSettings({
                        ...settings,
                        animationType: 'smooth-motion',
                        transitionSeconds: 0.30,
                        exitAnimation: settings.exitAnimation === 'instant' ? 'mirror' : settings.exitAnimation,
                      });
                    } else {
                      updateField('animationType', opt.id);
                    }
                    onReplayAnimation();
                  }}
                >
                  <strong>{opt.label}</strong>
                  <small>{opt.detail}</small>
                </button>
              );
            })}
          </div>

          <div className="studio-bg-row">
            <span>Exit Style</span>
            <div className="studio-segmented compact" role="radiogroup" aria-label="Verse exit animation">
              {(
                [
                  { id: 'mirror', label: 'Mirror In' },
                  { id: 'fade-only', label: 'Soft Fade' },
                  { id: 'instant', label: 'Hard Cut' },
                ] as Array<{ id: ExitAnimationType; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.exitAnimation === opt.id}
                  disabled={settings.animationType === 'instant'}
                  className={settings.exitAnimation === opt.id ? 'active' : ''}
                  onClick={() => updateField('exitAnimation', opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Transition Duration</span>
              <strong>{settings.animationType === 'instant' ? '0.00 s' : `${settings.transitionSeconds.toFixed(2)} s`}</strong>
            </div>
            <input
              type="range"
              min={0.20}
              max={1.10}
              step={0.05}
              value={settings.transitionSeconds}
              disabled={settings.animationType === 'instant'}
              onChange={(e) => updateField('transitionSeconds', Number(e.target.value))}
            />
          </label>

          <label className="studio-slider-row">
            <div className="studio-slider-meta">
              <span>Slide Distance</span>
              <strong>{motionUsesDistance ? `${effectiveMotionPx} px` : 'None'}</strong>
            </div>
            <input
              type="range"
              min={0}
              max={64}
              step={2}
              value={settings.motionDistancePx}
              disabled={!motionUsesDistance}
              onChange={(e) => updateField('motionDistancePx', Number(e.target.value))}
            />
          </label>
        </div>
      )}
    </div>
  );
}
