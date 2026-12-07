'use client';
import { useState, useEffect, useMemo } from 'react';
import dynamic from 'next/dynamic';
import {
  Play, Square, SkipForward, AlertTriangle, Zap, AlertCircle,
  Navigation, Users, Clock, Radio, CheckCircle2, ShieldCheck,
  Plus, Trash2, Download, Copy, Check, Sliders, FileJson,
  Server, RefreshCw, Sparkles, Wifi, WifiOff,
} from 'lucide-react';
import {
  SCENARIOS, NODES, EDGES, Scenario, Disruption, TransportRequest,
  B1_RESULTS, B2_PROJECTED, B3_PROJECTED, Metrics,
} from '@/lib/data';
import { simulateControllerRoutes, SimController, SimulatedControllerOutput } from '@/lib/simEngine';
import {
  BackendHealth,
  checkBackendHealth,
  getDefaultBackendUrl,
  runLiveBackendSimulation,
} from '@/lib/apiClient';
import FleetPanel from '@/components/FleetPanel';

const NetworkCanvas = dynamic(() => import('@/components/NetworkCanvas'), { ssr: false });

const DISRUPTION_META: Record<string, { color: string; Icon: React.ComponentType<{size?:number;strokeWidth?:number;color?:string;style?:React.CSSProperties}> }> = {
  road_closure:      { color: '#f43f5e', Icon: AlertTriangle },
  congestion:        { color: '#f59e0b', Icon: AlertCircle   },
  vehicle_breakdown: { color: '#f59e0b', Icon: Zap           },
  demand_surge:      { color: '#00d4ff', Icon: Navigation    },
};

const PRIORITY_COLOR: Record<number, { color: string; label: string }> = {
  1: { color: '#f43f5e', label: 'P1 — High'   },
  2: { color: '#f59e0b', label: 'P2 — Medium' },
  3: { color: '#10b981', label: 'P3 — Low'    },
};

const CONTROLLERS: {
  id: SimController;
  name: string;
  subtitle: string;
  color: string;
}[] = [
  {
    id: 'B1',
    name: 'B1 — Rule-Based SOP',
    subtitle: 'Dijkstra on structured DB only; blind to text alerts.',
    color: '#00d4ff',
  },
  {
    id: 'B2',
    name: 'B2 — Single-LLM',
    subtitle: 'Monolithic Gemini prompt; parses text, no routing tool.',
    color: '#f59e0b',
  },
  {
    id: 'B3',
    name: 'B3 — Multi-Agent',
    subtitle: 'Traffic + Fleet + Dijkstra Tool + Coordinator + Guard.',
    color: '#8b5cf6',
  },
];

const INITIAL_CUSTOM_SCENARIO: Scenario = {
  id: 'CUSTOM',
  level: 3,
  name: 'Custom Scenario',
  description: 'User-defined road closures, text alerts, congestion, and passenger requests.',
  numVehicles: 6,
  disruptions: [
    { id: 'D1', type: 'road_closure', edge: ['B2', 'C2'], label: 'Road Closure: B2↔C2' },
    { id: 'D2', type: 'road_closure', edge: ['A1', 'B1'], label: 'Police Radio: A1↔B1 closed (text-only)', reportedViaTextOnly: true, streetName: 'North Ave (A1↔B1)' },
    { id: 'D3', type: 'congestion', edge: ['B3', 'C3'], congestionFactor: 3.0, label: 'Congestion ×3: B3↔C3' },
  ],
  requests: [
    { id: 'R1', origin: 'A0', destination: 'D3', time: 50, passengers: 2, priority: 1 },
    { id: 'R2', origin: 'A2', destination: 'D2', time: 70, passengers: 1, priority: 2 },
  ],
  textAlerts: [
    '"Police radio: North Ave between A1 and B1 is closed for emergency response."',
  ],
};

function DisruptionDetail({ d }: { d: Disruption }) {
  const meta = DISRUPTION_META[d.type] ?? DISRUPTION_META.road_closure;
  const { Icon } = meta;
  const extras: string[] = [];
  if (d.edge)               extras.push(`Edge: ${d.edge[0]}↔${d.edge[1]}`);
  if (d.vehicleId)          extras.push(`Vehicle: ${d.vehicleId}`);
  if (d.congestionFactor)   extras.push(`Factor: ×${d.congestionFactor}`);
  if (d.surgeMultiplier)    extras.push(`Multiplier: ×${d.surgeMultiplier}`);
  if (d.surgeNodes?.length) extras.push(`Nodes: ${d.surgeNodes.join(', ')}`);
  if (d.reportedViaTextOnly) extras.push('Text-Only Alert');

  return (
    <div style={{
      display: 'flex', gap: 10, padding: '8px 12px', borderRadius: 10,
      background: `${meta.color}0d`, border: `1px solid ${meta.color}30`,
    }}>
      <Icon size={14} color={meta.color} strokeWidth={2} style={{ flexShrink: 0, marginTop: 2 }} />
      <div>
        <div style={{ fontSize: 12, color: meta.color, fontWeight: 600, marginBottom: 2 }}>{d.label}</div>
        {extras.length > 0 && (
          <div style={{ fontSize: 10, color: '#475569' }}>{extras.join(' · ')}</div>
        )}
      </div>
    </div>
  );
}

export default function SimulatorPage() {
  const [selectedPresetIdx, setSelectedPresetIdx] = useState<number>(0);
  const [isCustomMode, setIsCustomMode] = useState<boolean>(false);
  const [customScenario, setCustomScenario] = useState<Scenario>(INITIAL_CUSTOM_SCENARIO);

  const [activeCtrl, setActiveCtrl] = useState<SimController | null>(null);
  const [completed, setCompleted] = useState<Record<SimController, boolean>>({ B1: false, B2: false, B3: false });
  const [autoSequence, setAutoSequence] = useState(false);

  // Custom builder form state
  const [closureEdgeIdx, setClosureEdgeIdx] = useState(0);
  const [closureTextOnly, setClosureTextOnly] = useState(true);
  const [congestEdgeIdx, setCongestEdgeIdx] = useState(14);
  const [congestFactorInput, setCongestFactorInput] = useState(3.0);
  const [newOrigin, setNewOrigin] = useState('A0');
  const [newDest, setNewDest] = useState('D3');
  const [newPassengers, setNewPassengers] = useState(2);
  const [newPriority, setNewPriority] = useState(1);
  const [newAlertText, setNewAlertText] = useState('');

  // JSON import/export UI state
  const [showJsonEditor, setShowJsonEditor] = useState(false);
  const [jsonInputText, setJsonInputText] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [outputTab, setOutputTab] = useState<SimController>('B3');
  const [showOutputJson, setShowOutputJson] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);

  // Live Python + LangGraph backend connection state
  const defaultBackend = useMemo(() => getDefaultBackendUrl(), []);
  const [executionMode, setExecutionMode] = useState<'local' | 'live'>(() => (defaultBackend ? 'live' : 'local'));
  const [backendUrl, setBackendUrl] = useState<string>(() => defaultBackend || 'http://127.0.0.1:8000');
  const [apiKeyOverride, setApiKeyOverride] = useState<string>('');
  const [backendHealth, setBackendHealth] = useState<BackendHealth | null>(null);
  const [healthChecking, setHealthChecking] = useState(false);
  const [liveOutputs, setLiveOutputs] = useState<Partial<Record<SimController, SimulatedControllerOutput>> | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [lastWallMs, setLastWallMs] = useState<number | null>(null);

  const scenario: Scenario = isCustomMode ? customScenario : SCENARIOS[selectedPresetIdx];

  const resetPlayback = () => {
    setActiveCtrl(null);
    setAutoSequence(false);
    setCompleted({ B1: false, B2: false, B3: false });
    setLiveOutputs(null);
    setLiveError(null);
    setLastWallMs(null);
  };

  const refreshHealth = async (urlToCheck = backendUrl) => {
    if (!urlToCheck.trim()) {
      setBackendHealth(null);
      return;
    }
    setHealthChecking(true);
    try {
      const h = await checkBackendHealth(urlToCheck);
      setBackendHealth(h);
      setLiveError(null);
    } catch (e) {
      setBackendHealth(null);
      setLiveError(
        `Backend unreachable (${e instanceof Error ? e.message : 'connection error'}). Using offline browser TS simulation as fallback.`,
      );
    } finally {
      setHealthChecking(false);
    }
  };

  useEffect(() => {
    if (executionMode === 'live' && backendUrl.trim()) {
      void refreshHealth(backendUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [executionMode]);

  const selectPreset = (idx: number) => {
    setIsCustomMode(false);
    setSelectedPresetIdx(idx);
    resetPlayback();
  };

  const enterCustomMode = (seedFromCurrent = false) => {
    if (seedFromCurrent && !isCustomMode) {
      const base = SCENARIOS[selectedPresetIdx];
      setCustomScenario({
        ...base,
        id: 'CUSTOM',
        name: `Custom (from ${base.id})`,
        disruptions: base.disruptions.map(d => ({ ...d })),
        requests: base.requests.map(r => ({ ...r })),
        textAlerts: [...(base.textAlerts ?? [])],
      });
    }
    setIsCustomMode(true);
    resetPlayback();
  };

  // Sequential one-by-one timer: B1 -> B2 -> B3
  useEffect(() => {
    if (!autoSequence || !activeCtrl) return;
    const timer = setTimeout(() => {
      setCompleted(prev => ({ ...prev, [activeCtrl]: true }));
      if (activeCtrl === 'B1') {
        setActiveCtrl('B2');
      } else if (activeCtrl === 'B2') {
        setActiveCtrl('B3');
      } else {
        setActiveCtrl(null);
        setAutoSequence(false);
      }
    }, 4500);
    return () => clearTimeout(timer);
  }, [autoSequence, activeCtrl]);

  const runLiveControllers = async (controllers: SimController[]) => {
    setLiveLoading(true);
    setLiveError(null);
    try {
      const res = await runLiveBackendSimulation(backendUrl, scenario, controllers, apiKeyOverride);
      setLiveOutputs(prev => ({ ...(prev ?? {}), ...res.outputs }));
      setLastWallMs(res.totalWallMs);
      setCompleted(prev => {
        const next = { ...prev };
        controllers.forEach(c => {
          if (res.outputs[c]) next[c] = true;
        });
        return next;
      });
      if (controllers.length === 1) {
        setActiveCtrl(controllers[0]);
      } else {
        setActiveCtrl('B3');
      }
      return true;
    } catch (e) {
      setLiveError(
        `Live backend call failed (${e instanceof Error ? e.message : 'unknown error'}). Showing offline browser TS fallback.`,
      );
      return false;
    } finally {
      setLiveLoading(false);
    }
  };

  const toggleSingleController = async (id: SimController) => {
    setAutoSequence(false);
    if (activeCtrl === id) {
      setCompleted(prev => ({ ...prev, [id]: true }));
      setActiveCtrl(null);
    } else {
      if (executionMode === 'live' && !liveOutputs?.[id]) {
        await runLiveControllers([id]);
      } else {
        setActiveCtrl(id);
      }
    }
  };

  const startSequential = () => {
    if (autoSequence) {
      setAutoSequence(false);
      setActiveCtrl(null);
      return;
    }
    setCompleted({ B1: false, B2: false, B3: false });
    setAutoSequence(true);
    setActiveCtrl('B1');
  };

  // Offline TS fallback outputs + live backend outputs overlay
  const localSimOutputs: Record<SimController, SimulatedControllerOutput> = useMemo(() => ({
    B1: simulateControllerRoutes(scenario, 'B1'),
    B2: simulateControllerRoutes(scenario, 'B2'),
    B3: simulateControllerRoutes(scenario, 'B3'),
  }), [scenario]);

  const simOutputs: Record<SimController, SimulatedControllerOutput> = useMemo(() => ({
    B1: executionMode === 'live' && liveOutputs?.B1 ? liveOutputs.B1 : localSimOutputs.B1,
    B2: executionMode === 'live' && liveOutputs?.B2 ? liveOutputs.B2 : localSimOutputs.B2,
    B3: executionMode === 'live' && liveOutputs?.B3 ? liveOutputs.B3 : localSimOutputs.B3,
  }), [executionMode, liveOutputs, localSimOutputs]);

  const getBenchmarkMetrics = (id: SimController): Metrics | undefined => {
    if (isCustomMode) return undefined;
    if (executionMode === 'live' && liveOutputs?.[id]) return undefined;
    if (id === 'B1') return B1_RESULTS[scenario.id]?.metrics;
    if (id === 'B2') return B2_PROJECTED[scenario.id];
    return B3_PROJECTED[scenario.id];
  };

  // Custom builders
  const addClosure = () => {
    const edge = EDGES[closureEdgeIdx];
    if (!edge) return;
    const id = `D${customScenario.disruptions.length + 1}`;
    const label = closureTextOnly
      ? `Text Alert Closure: ${edge[0]}↔${edge[1]}`
      : `Road Closure: ${edge[0]}↔${edge[1]}`;
    const newDisruption: Disruption = {
      id,
      type: 'road_closure',
      edge: [edge[0], edge[1]],
      label,
      reportedViaTextOnly: closureTextOnly,
    };
    const nextAlerts = closureTextOnly
      ? [...(customScenario.textAlerts ?? []), `"Radio alert: Segment ${edge[0]}–${edge[1]} is closed to traffic."`]
      : customScenario.textAlerts;
    setCustomScenario(prev => ({
      ...prev,
      disruptions: [...prev.disruptions, newDisruption],
      textAlerts: nextAlerts,
    }));
    resetPlayback();
  };

  const addCongestion = () => {
    const edge = EDGES[congestEdgeIdx];
    if (!edge) return;
    const id = `D${customScenario.disruptions.length + 1}`;
    const newDisruption: Disruption = {
      id,
      type: 'congestion',
      edge: [edge[0], edge[1]],
      congestionFactor: congestFactorInput,
      label: `Congestion ×${congestFactorInput}: ${edge[0]}↔${edge[1]}`,
    };
    setCustomScenario(prev => ({
      ...prev,
      disruptions: [...prev.disruptions, newDisruption],
    }));
    resetPlayback();
  };

  const toggleVehicleBreakdown = (vid: string) => {
    setCustomScenario(prev => {
      const exists = prev.disruptions.some(d => d.type === 'vehicle_breakdown' && d.vehicleId === vid);
      const disruptions = exists
        ? prev.disruptions.filter(d => !(d.type === 'vehicle_breakdown' && d.vehicleId === vid))
        : [...prev.disruptions, { id: `D${prev.disruptions.length + 1}`, type: 'vehicle_breakdown' as const, vehicleId: vid, label: `Breakdown: ${vid}` }];
      return { ...prev, disruptions };
    });
    resetPlayback();
  };

  const removeDisruption = (id: string) => {
    setCustomScenario(prev => ({
      ...prev,
      disruptions: prev.disruptions.filter(d => d.id !== id),
    }));
    resetPlayback();
  };

  const addRequest = () => {
    const nextNum = customScenario.requests.length + 1;
    const newReq: TransportRequest = {
      id: `R${nextNum}`,
      origin: newOrigin,
      destination: newDest,
      time: 40 + nextNum * 15,
      passengers: newPassengers,
      priority: newPriority,
    };
    setCustomScenario(prev => ({
      ...prev,
      requests: [...prev.requests, newReq],
    }));
    resetPlayback();
  };

  const removeRequest = (id: string) => {
    setCustomScenario(prev => ({
      ...prev,
      requests: prev.requests.filter(r => r.id !== id),
    }));
    resetPlayback();
  };

  const addTextAlert = () => {
    const trimmed = newAlertText.trim();
    if (!trimmed) return;
    setCustomScenario(prev => ({
      ...prev,
      textAlerts: [...(prev.textAlerts ?? []), trimmed],
    }));
    setNewAlertText('');
    resetPlayback();
  };

  const applyImportedJson = () => {
    try {
      const parsed = JSON.parse(jsonInputText) as Partial<Scenario>;
      if (!Array.isArray(parsed.disruptions) || !Array.isArray(parsed.requests)) {
        setJsonError('JSON must include "disruptions" and "requests" arrays.');
        return;
      }
      setCustomScenario({
        id: 'CUSTOM',
        level: typeof parsed.level === 'number' ? parsed.level : 3,
        name: parsed.name || 'Imported Custom Scenario',
        description: parsed.description || 'Imported custom case JSON.',
        numVehicles: typeof parsed.numVehicles === 'number' ? parsed.numVehicles : 6,
        disruptions: parsed.disruptions,
        requests: parsed.requests,
        textAlerts: Array.isArray(parsed.textAlerts) ? parsed.textAlerts : [],
      });
      setIsCustomMode(true);
      setJsonError(null);
      setShowJsonEditor(false);
      resetPlayback();
    } catch (e) {
      setJsonError(e instanceof Error ? e.message : 'Invalid JSON');
    }
  };

  const fullExportPayload = useMemo(() => JSON.stringify({
    exportedAt: new Date().toISOString(),
    scenario,
    outputs: simOutputs,
  }, null, 2), [scenario, simOutputs]);

  const copyOutputJson = async () => {
    try {
      await navigator.clipboard.writeText(fullExportPayload);
      setCopiedOutput(true);
      setTimeout(() => setCopiedOutput(false), 2000);
    } catch {
      // Fallback ignored if clipboard permission unavailable
    }
  };

  const downloadOutputJson = () => {
    const blob = new Blob([fullExportPayload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${scenario.id.toLowerCase()}_simulation_output.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const activeOutput = simOutputs[outputTab];

  return (
    <div style={{ maxWidth: 1280, margin: '0 auto', padding: '40px 24px', display: 'flex', flexDirection: 'column', gap: 28 }}>

      {/* Header + Scenario Pills + Custom Toggle */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: 16 }}>
        <div>
          <div className="section-label">Network Simulator</div>
          <h1 style={{ fontSize: 28, fontWeight: 800, color: '#f1f5f9', marginBottom: 8 }}>
            Side-by-Side Controller Simulation ({scenario.id})
          </h1>
          <p style={{ color: '#64748b', fontSize: 14 }}>
            Run <strong>B1</strong>, <strong>B2</strong>, and <strong>B3</strong> one by one on presets <code>L1</code>–<code>L5</code> or build a <strong>Custom</strong> case and inspect/export outputs.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="glass-static" style={{ padding: '5px', display: 'flex', gap: 4, borderRadius: 12 }}>
            {SCENARIOS.map((s, i) => (
              <button
                key={s.id}
                id={`scenario-${s.id.toLowerCase()}`}
                onClick={() => selectPreset(i)}
                style={{
                  padding: '7px 13px', borderRadius: 8, border: 'none', cursor: 'pointer',
                  fontWeight: 700, fontSize: 12, fontFamily: 'Inter,sans-serif',
                  background: !isCustomMode && selectedPresetIdx === i ? 'rgba(0,212,255,0.16)' : 'transparent',
                  color: !isCustomMode && selectedPresetIdx === i ? '#00d4ff' : '#64748b',
                  transition: 'all 0.2s ease',
                }}
              >
                {s.id}
              </button>
            ))}
            <button
              id="scenario-custom"
              onClick={() => enterCustomMode(false)}
              style={{
                padding: '7px 13px', borderRadius: 8, border: 'none', cursor: 'pointer',
                fontWeight: 700, fontSize: 12, fontFamily: 'Inter,sans-serif',
                background: isCustomMode ? 'rgba(16,185,129,0.18)' : 'transparent',
                color: isCustomMode ? '#10b981' : '#64748b',
                display: 'flex', alignItems: 'center', gap: 5, transition: 'all 0.2s ease',
              }}
            >
              <Sliders size={12} strokeWidth={2.2} /> Custom
            </button>
          </div>

          <button
            id="run-sequential-btn"
            onClick={startSequential}
            style={{
              padding: '9px 16px', borderRadius: 10, border: 'none', cursor: 'pointer',
              background: autoSequence ? 'rgba(244,63,94,0.2)' : 'linear-gradient(135deg, #00d4ff, #8b5cf6)',
              color: autoSequence ? '#f43f5e' : '#020817',
              fontWeight: 700, fontSize: 12, fontFamily: 'Inter,sans-serif',
              display: 'flex', alignItems: 'center', gap: 6,
            }}
          >
            {autoSequence
              ? <><Square size={12} strokeWidth={2.5} /> Stop Sequence ({activeCtrl})</>
              : <><SkipForward size={13} strokeWidth={2.5} /> Step One-by-One (B1 → B2 → B3)</>
            }
          </button>
        </div>
      </div>

      {/* ── Live Python + LangGraph Backend Bridge ───────────────────────────── */}
      <div className="glass-static" style={{
        padding: '14px 18px',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        borderLeft: executionMode === 'live' ? '3px solid #8b5cf6' : '3px solid #00d4ff',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <Server size={16} color={executionMode === 'live' ? '#8b5cf6' : '#00d4ff'} />
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: '#f1f5f9', display: 'flex', alignItems: 'center', gap: 8 }}>
                Execution Engine
                <span style={{
                  fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999,
                  background: executionMode === 'live'
                    ? (backendHealth ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)')
                    : 'rgba(0,212,255,0.14)',
                  color: executionMode === 'live'
                    ? (backendHealth ? '#10b981' : '#f59e0b')
                    : '#00d4ff',
                  display: 'inline-flex', alignItems: 'center', gap: 4,
                }}>
                  {executionMode === 'live' ? (
                    backendHealth
                      ? <><Wifi size={10} /> Connected ({backendHealth.hasServerKey ? 'Server Key Active' : 'Needs UI Key'})</>
                      : <><WifiOff size={10} /> Offline / Fallback Ready</>
                  ) : (
                    'Instant Browser TS'
                  )}
                </span>
              </div>
              <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                {executionMode === 'live'
                  ? 'Calls FastAPI -> LangGraph B3 + LangChain B2 + Rule-Based B1 + Safety Guard (auto-falls back to TS if offline).'
                  : 'Runs deterministic TypeScript simulation locally in your browser with zero latency or API cost.'}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', padding: 3, borderRadius: 9, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <button
                onClick={() => setExecutionMode('local')}
                style={{
                  padding: '6px 11px', borderRadius: 7, border: 'none', cursor: 'pointer',
                  fontSize: 11, fontWeight: 700, fontFamily: 'Inter,sans-serif',
                  background: executionMode === 'local' ? 'rgba(0,212,255,0.18)' : 'transparent',
                  color: executionMode === 'local' ? '#00d4ff' : '#64748b',
                }}
              >
                Browser TS (Offline)
              </button>
              <button
                onClick={() => setExecutionMode('live')}
                style={{
                  padding: '6px 11px', borderRadius: 7, border: 'none', cursor: 'pointer',
                  fontSize: 11, fontWeight: 700, fontFamily: 'Inter,sans-serif',
                  background: executionMode === 'live' ? 'rgba(139,92,246,0.22)' : 'transparent',
                  color: executionMode === 'live' ? '#a78bfa' : '#64748b',
                }}
              >
                Live Python + LangGraph
              </button>
            </div>

            {executionMode === 'live' && (
              <button
                disabled={liveLoading}
                onClick={() => void runLiveControllers(['B1', 'B2', 'B3'])}
                style={{
                  padding: '7px 14px', borderRadius: 9, border: 'none',
                  cursor: liveLoading ? 'wait' : 'pointer',
                  background: 'linear-gradient(135deg, #8b5cf6, #00d4ff)',
                  color: '#020817', fontWeight: 700, fontSize: 11, fontFamily: 'Inter,sans-serif',
                  display: 'flex', alignItems: 'center', gap: 6, opacity: liveLoading ? 0.7 : 1,
                }}
              >
                <Sparkles size={12} />
                {liveLoading ? 'Running Gemini + LangGraph...' : 'Run All Live (B1 + B2 + B3)'}
              </button>
            )}
          </div>
        </div>

        {executionMode === 'live' && (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="text"
              value={backendUrl}
              onChange={e => setBackendUrl(e.target.value)}
              placeholder="Backend URL (e.g. https://your-api.onrender.com or http://127.0.0.1:8000)"
              style={{
                flex: '2 1 260px', padding: '7px 10px', borderRadius: 8, fontSize: 11, fontFamily: 'monospace',
                background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)',
              }}
            />
            <input
              type="password"
              value={apiKeyOverride}
              onChange={e => setApiKeyOverride(e.target.value)}
              placeholder="Optional Gemini Key override (uses Render server key if empty)"
              style={{
                flex: '1 1 220px', padding: '7px 10px', borderRadius: 8, fontSize: 11,
                background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)',
              }}
            />
            <button
              disabled={healthChecking}
              onClick={() => void refreshHealth(backendUrl)}
              style={{
                padding: '7px 12px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.12)',
                background: 'rgba(255,255,255,0.04)', color: '#cbd5e1', fontSize: 11, fontWeight: 600,
                cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              <RefreshCw size={11} /> {healthChecking ? 'Checking...' : 'Check Backend'}
            </button>
            {lastWallMs !== null && (
              <span style={{ fontSize: 11, color: '#10b981', fontFamily: 'monospace' }}>
                Live API wall time: {(lastWallMs / 1000).toFixed(2)}s
              </span>
            )}
          </div>
        )}

        {executionMode === 'live' && liveError && (
          <div style={{
            padding: '8px 12px', borderRadius: 8, fontSize: 11, color: '#f59e0b',
            background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.28)',
          }}>
            {liveError}
          </div>
        )}
      </div>

      {/* ── Custom Case Input Builder ───────────────────────────────────────── */}
      {isCustomMode && (
        <div className="glass-static" style={{ padding: '20px 22px', borderLeft: '3px solid #10b981', display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#10b981' }}>
                Custom Case Input Builder
              </div>
              <div style={{ fontSize: 13, color: '#94a3b8', marginTop: 2 }}>
                Add closures, text-only alerts, congestion, breakdowns, or requests — or paste raw Scenario JSON.
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#94a3b8' }}>
                Fleet SoC Tier:
                <select
                  value={customScenario.level}
                  onChange={e => { setCustomScenario(prev => ({ ...prev, level: Number(e.target.value) })); resetPlayback(); }}
                  style={{ padding: '5px 8px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 11 }}
                >
                  {[1, 2, 3, 4, 5].map(lv => (
                    <option key={lv} value={lv}>L{lv} ({lv <= 3 ? '35–95% SoC' : '25–80% SoC'})</option>
                  ))}
                </select>
              </label>
              <button
                onClick={() => {
                  const base = SCENARIOS[selectedPresetIdx];
                  setCustomScenario({
                    ...base,
                    id: 'CUSTOM',
                    name: `Custom (from ${base.id})`,
                    disruptions: base.disruptions.map(d => ({ ...d })),
                    requests: base.requests.map(r => ({ ...r })),
                    textAlerts: [...(base.textAlerts ?? [])],
                  });
                  resetPlayback();
                }}
                style={{
                  padding: '6px 12px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.1)',
                  background: 'rgba(255,255,255,0.04)', color: '#94a3b8', fontSize: 11, fontWeight: 600, cursor: 'pointer',
                }}
              >
                Clone {SCENARIOS[selectedPresetIdx].id} into Custom
              </button>
              <button
                onClick={() => {
                  setJsonInputText(JSON.stringify(customScenario, null, 2));
                  setJsonError(null);
                  setShowJsonEditor(s => !s);
                }}
                style={{
                  padding: '6px 12px', borderRadius: 8, border: '1px solid rgba(0,212,255,0.25)',
                  background: 'rgba(0,212,255,0.08)', color: '#00d4ff', fontSize: 11, fontWeight: 600,
                  cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5,
                }}
              >
                <FileJson size={12} /> {showJsonEditor ? 'Hide JSON Input' : 'Paste / Edit JSON'}
              </button>
            </div>
          </div>

          {showJsonEditor && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <textarea
                value={jsonInputText}
                onChange={e => setJsonInputText(e.target.value)}
                rows={8}
                style={{
                  width: '100%', padding: 12, borderRadius: 10, fontFamily: 'monospace', fontSize: 11,
                  background: 'rgba(0,0,0,0.45)', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.1)',
                }}
              />
              {jsonError && <div style={{ fontSize: 11, color: '#f43f5e' }}>{jsonError}</div>}
              <div>
                <button
                  onClick={applyImportedJson}
                  style={{
                    padding: '7px 14px', borderRadius: 8, border: 'none', cursor: 'pointer',
                    background: '#10b981', color: '#020817', fontWeight: 700, fontSize: 12,
                  }}
                >
                  Apply JSON Case
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(270px, 1fr))', gap: 16 }}>
            {/* Road Closure Input */}
            <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#f43f5e', marginBottom: 8 }}>Add Road Closure</div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                <select
                  value={closureEdgeIdx}
                  onChange={e => setClosureEdgeIdx(Number(e.target.value))}
                  style={{ flex: 1, padding: '6px 8px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}
                >
                  {EDGES.map(([a, b], idx) => (
                    <option key={`${a}-${b}`} value={idx}>{a} ↔ {b}</option>
                  ))}
                </select>
                <button
                  onClick={addClosure}
                  style={{ padding: '6px 10px', borderRadius: 6, border: 'none', background: '#f43f5e', color: '#fff', fontSize: 11, fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  <Plus size={12} /> Add
                </button>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#94a3b8', cursor: 'pointer' }}>
                <input type="checkbox" checked={closureTextOnly} onChange={e => setClosureTextOnly(e.target.checked)} />
                Text-only alert (B1 blind spot)
              </label>
            </div>

            {/* Congestion Input */}
            <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#f59e0b', marginBottom: 8 }}>Add Congestion</div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select
                  value={congestEdgeIdx}
                  onChange={e => setCongestEdgeIdx(Number(e.target.value))}
                  style={{ flex: 1, padding: '6px 8px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}
                >
                  {EDGES.map(([a, b], idx) => (
                    <option key={`${a}-${b}`} value={idx}>{a} ↔ {b}</option>
                  ))}
                </select>
                <select
                  value={congestFactorInput}
                  onChange={e => setCongestFactorInput(Number(e.target.value))}
                  style={{ width: 68, padding: '6px 6px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}
                >
                  {[2.0, 2.5, 3.0, 3.5, 4.0, 5.0].map(f => (
                    <option key={f} value={f}>×{f}</option>
                  ))}
                </select>
                <button
                  onClick={addCongestion}
                  style={{ padding: '6px 10px', borderRadius: 6, border: 'none', background: '#f59e0b', color: '#020817', fontSize: 11, fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  <Plus size={12} /> Add
                </button>
              </div>
              <div style={{ marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {['V001','V002','V003','V004','V005','V006'].map(vid => {
                  const broken = customScenario.disruptions.some(d => d.type === 'vehicle_breakdown' && d.vehicleId === vid);
                  return (
                    <button
                      key={vid}
                      onClick={() => toggleVehicleBreakdown(vid)}
                      style={{
                        padding: '3px 8px', borderRadius: 999, fontSize: 10, fontWeight: 700, cursor: 'pointer',
                        border: `1px solid ${broken ? 'rgba(244,63,94,0.4)' : 'rgba(255,255,255,0.1)'}`,
                        background: broken ? 'rgba(244,63,94,0.16)' : 'rgba(255,255,255,0.03)',
                        color: broken ? '#f43f5e' : '#94a3b8',
                      }}
                    >
                      {broken ? `✕ ${vid}` : vid}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Request Input */}
            <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#00d4ff', marginBottom: 8 }}>Add Transport Request</div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <select value={newOrigin} onChange={e => setNewOrigin(e.target.value)} style={{ padding: '6px 6px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}>
                  {NODES.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
                <span style={{ color: '#64748b', fontSize: 12 }}>→</span>
                <select value={newDest} onChange={e => setNewDest(e.target.value)} style={{ padding: '6px 6px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}>
                  {NODES.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
                <select value={newPassengers} onChange={e => setNewPassengers(Number(e.target.value))} style={{ padding: '6px 6px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}>
                  {[1, 2, 3, 4].map(p => <option key={p} value={p}>{p} pax</option>)}
                </select>
                <select value={newPriority} onChange={e => setNewPriority(Number(e.target.value))} style={{ padding: '6px 6px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 12 }}>
                  <option value={1}>P1 (3×)</option>
                  <option value={2}>P2 (1×)</option>
                  <option value={3}>P3 (1×)</option>
                </select>
                <button
                  onClick={addRequest}
                  style={{ padding: '6px 10px', borderRadius: 6, border: 'none', background: '#00d4ff', color: '#020817', fontSize: 11, fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  <Plus size={12} /> Add
                </button>
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                <input
                  type="text"
                  placeholder="Optional text/radio alert..."
                  value={newAlertText}
                  onChange={e => setNewAlertText(e.target.value)}
                  style={{ flex: 1, padding: '5px 8px', borderRadius: 6, background: '#0f172a', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.12)', fontSize: 11 }}
                />
                <button
                  onClick={addTextAlert}
                  style={{ padding: '5px 10px', borderRadius: 6, border: 'none', background: 'rgba(245,158,11,0.2)', color: '#f59e0b', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
                >
                  + Alert
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── 3 Side-by-Side Controller Simulation Canvases ──────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', gap: 16 }}>
        {CONTROLLERS.map(ctrl => {
          const isRunning = activeCtrl === ctrl.id;
          const isDone = completed[ctrl.id];
          const isLiveResult = executionMode === 'live' && Boolean(liveOutputs?.[ctrl.id]);
          const bench = getBenchmarkMetrics(ctrl.id);
          const simOutput = simOutputs[ctrl.id];
          const simSum = simOutput.summary;
          const liveTel = simOutput.telemetry;
          const displayRfr = bench ? bench.rfr : simSum.rfrWeightedPercent;
          const displayHcvr = bench ? bench.hcvr : simSum.hcvrPrePercent;
          const hasClosedViolation = simSum.preGuardViolations > 0;

          return (
            <div
              key={ctrl.id}
              className="glass-static"
              style={{
                padding: 0,
                overflow: 'hidden',
                border: isRunning ? `1px solid ${ctrl.color}` : '1px solid rgba(255,255,255,0.08)',
                boxShadow: isRunning ? `0 0 22px ${ctrl.color}25` : 'none',
                transition: 'all 0.2s ease',
              }}
            >
              {/* Card Header */}
              <div style={{
                padding: '12px 16px',
                borderBottom: '1px solid rgba(255,255,255,0.06)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
              }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700, color: ctrl.color }}>{ctrl.name}</div>
                  <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>{ctrl.subtitle}</div>
                </div>

                <button
                  id={`run-${ctrl.id.toLowerCase()}-btn`}
                  onClick={() => toggleSingleController(ctrl.id)}
                  style={{
                    padding: '6px 12px', borderRadius: 8, border: 'none', cursor: 'pointer',
                    background: isRunning ? 'rgba(244,63,94,0.2)' : `${ctrl.color}22`,
                    color: isRunning ? '#f43f5e' : ctrl.color,
                    fontWeight: 700, fontSize: 11, fontFamily: 'Inter,sans-serif',
                    display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0,
                  }}
                >
                  {isRunning
                    ? <><Square size={11} strokeWidth={2.5} /> Stop</>
                    : <><Play size={11} strokeWidth={2.5} /> Run {ctrl.id}</>
                  }
                </button>
              </div>

              {/* Status Strip */}
              <div style={{
                padding: '6px 16px',
                background: 'rgba(255,255,255,0.02)',
                borderBottom: '1px solid rgba(255,255,255,0.05)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10,
              }}>
                <span style={{ color: isRunning ? ctrl.color : isDone ? '#10b981' : '#64748b', fontWeight: 700 }}>
                  {isLiveResult ? '⚡ Live Backend' : isRunning ? `● Running ${ctrl.id} on ${scenario.id}...` : isDone ? `✓ ${ctrl.id} Complete` : 'Idle — ready to run'}
                </span>
                <span style={{ color: '#94a3b8', fontFamily: 'monospace' }}>
                  RFR_w: <strong>{displayRfr.toFixed(1)}%</strong> · HCVR_pre: <strong>{displayHcvr.toFixed(1)}%</strong>
                </span>
              </div>

              {/* Road Grid Canvas */}
              <div style={{ background: 'rgba(0,0,0,0.35)', padding: 10 }}>
                <NetworkCanvas scenario={scenario} playing={isRunning} controller={ctrl.id} canvasSize={360} simOutput={simOutput} />
              </div>

              {/* Controller-specific insight footer */}
              <div style={{ padding: '10px 14px', borderTop: '1px solid rgba(255,255,255,0.06)', fontSize: 11 }}>
                {hasClosedViolation ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#f43f5e' }}>
                    <AlertTriangle size={12} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                    <span>{simSum.preGuardViolations} trip(s) flagged by Safety Guard (repaired safely).</span>
                  </div>
                ) : liveTel ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#a78bfa' }}>
                    <Sparkles size={12} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                    <span>
                      {liveTel.latencyMs} ms · {liveTel.inputTokens + liveTel.outputTokens} tok · ${liveTel.costUsd.toFixed(6)}
                    </span>
                  </div>
                ) : ctrl.id === 'B3' ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#10b981' }}>
                    <ShieldCheck size={12} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                    <span>Detours around all closures &amp; congestion; 0% post-guard HCVR.</span>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#94a3b8' }}>
                    <CheckCircle2 size={12} color={ctrl.color} strokeWidth={2.2} style={{ flexShrink: 0 }} />
                    <span>
                      {bench
                        ? `Latency: ${bench.latency < 10 ? `${bench.latency.toFixed(2)} ms` : `${bench.latency.toFixed(0)} ms`} · Tokens: ${bench.tokens}`
                        : `Avg detour: ×${simSum.avgDetourFactor} · Pre-guard violations: ${simSum.preGuardViolations}`}
                    </span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Legend */}
      <div className="glass-static" style={{ padding: '10px 16px', display: 'flex', flexWrap: 'wrap', gap: 18 }}>
        {Object.entries(DISRUPTION_META).map(([type, { color, Icon }]) => (
          <div key={type} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: '#64748b' }}>
            <Icon size={12} color={color} strokeWidth={2} />
            {type.replace(/_/g, ' ')}
          </div>
        ))}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#64748b' }}>
          <div style={{ width: 18, height: 2, background: '#f43f5e' }} /> P1 / Closed-link violation
        </div>
      </div>

      {/* ── Case Output Inspector & Export ─────────────────────────────────────── */}
      <div className="glass-static" style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#475569' }}>
              Case Output ({scenario.id})
            </div>
            <h2 style={{ fontSize: 16, fontWeight: 700, color: '#f1f5f9', marginTop: 2 }}>
              Per-Controller Routes &amp; Exportable Output
            </h2>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ display: 'flex', gap: 4, padding: 4, borderRadius: 10, background: 'rgba(255,255,255,0.04)' }}>
              {CONTROLLERS.map(c => (
                <button
                  key={c.id}
                  onClick={() => setOutputTab(c.id)}
                  style={{
                    padding: '5px 12px', borderRadius: 7, border: 'none', cursor: 'pointer',
                    fontSize: 11, fontWeight: 700, fontFamily: 'Inter,sans-serif',
                    background: outputTab === c.id ? `${c.color}22` : 'transparent',
                    color: outputTab === c.id ? c.color : '#64748b',
                  }}
                >
                  {c.id} Output
                </button>
              ))}
            </div>

            <button
              onClick={() => setShowOutputJson(s => !s)}
              style={{
                padding: '7px 12px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.1)',
                background: showOutputJson ? 'rgba(139,92,246,0.16)' : 'rgba(255,255,255,0.04)',
                color: showOutputJson ? '#a78bfa' : '#e2e8f0',
                fontSize: 11, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              <FileJson size={12} /> {showOutputJson ? 'Hide JSON' : 'View JSON'}
            </button>

            <button
              onClick={copyOutputJson}
              style={{
                padding: '7px 12px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.1)',
                background: 'rgba(255,255,255,0.04)', color: copiedOutput ? '#10b981' : '#e2e8f0',
                fontSize: 11, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              {copiedOutput ? <><Check size={12} /> Copied JSON</> : <><Copy size={12} /> Copy JSON</>}
            </button>

            <button
              onClick={downloadOutputJson}
              style={{
                padding: '7px 12px', borderRadius: 8, border: '1px solid rgba(0,212,255,0.3)',
                background: 'rgba(0,212,255,0.1)', color: '#00d4ff',
                fontSize: 11, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              <Download size={12} /> Download JSON
            </button>
          </div>
        </div>

        {/* Side-by-Side Comparison Summary Cards */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
          {CONTROLLERS.map(c => {
            const sum = simOutputs[c.id].summary;
            return (
              <div
                key={c.id}
                onClick={() => setOutputTab(c.id)}
                style={{
                  padding: '12px 14px', borderRadius: 12, cursor: 'pointer',
                  background: outputTab === c.id ? `${c.color}12` : 'rgba(255,255,255,0.02)',
                  border: outputTab === c.id ? `1px solid ${c.color}55` : '1px solid rgba(255,255,255,0.07)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: c.color }}>{c.name}</span>
                  <span style={{ fontSize: 10, color: '#64748b' }}>ADIF ×{sum.avgDetourFactor}</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, fontSize: 11 }}>
                  <div>
                    <div style={{ fontSize: 9, color: '#475569' }}>RFR_w</div>
                    <div style={{ fontWeight: 800, color: '#10b981' }}>{sum.rfrWeightedPercent}%</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 9, color: '#475569' }}>HCVR_pre</div>
                    <div style={{ fontWeight: 800, color: sum.hcvrPrePercent > 0 ? '#f43f5e' : '#10b981' }}>{sum.hcvrPrePercent}%</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 9, color: '#475569' }}>HCVR_post</div>
                    <div style={{ fontWeight: 800, color: '#10b981' }}>{sum.hcvrPostPercent}%</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 9, color: '#475569' }}>Avg Time</div>
                    <div style={{ fontWeight: 800, color: '#00d4ff' }}>{sum.avgTravelMinutes}m</div>
                  </div>
                </div>
                <div style={{ marginTop: 8, fontSize: 10, color: '#64748b' }}>
                  Served: <strong style={{ color: '#e2e8f0' }}>{sum.servedCount}</strong> · Repaired: <strong style={{ color: '#f59e0b' }}>{sum.repairedCount}</strong> · Unserved: <strong style={{ color: '#f43f5e' }}>{sum.unservedCount}</strong>
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Request</th>
                <th>OD</th>
                <th>Pri</th>
                <th>Vehicle</th>
                <th>Status</th>
                <th>Route</th>
                <th>Time (Est / Free)</th>
                <th>SoC (Init → Post)</th>
                <th>Guard Audit / Violations</th>
              </tr>
            </thead>
            <tbody>
              {activeOutput.requests.map(r => {
                const lowSoc = r.projectedPostTripSoc !== null && r.projectedPostTripSoc < 5;
                return (
                  <tr key={r.requestId}>
                    <td><code style={{ fontSize: 11, color: '#94a3b8' }}>{r.requestId}</code></td>
                    <td style={{ fontSize: 12, color: '#cbd5e1', whiteSpace: 'nowrap' }}>{r.origin} → {r.destination}</td>
                    <td>
                      <span style={{
                        fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999,
                        background: `${(PRIORITY_COLOR[r.priority] ?? PRIORITY_COLOR[3]).color}18`,
                        color: (PRIORITY_COLOR[r.priority] ?? PRIORITY_COLOR[3]).color,
                      }}>
                        P{r.priority}
                      </span>
                    </td>
                    <td style={{ fontSize: 12, color: '#00d4ff', fontWeight: 600 }}>
                      {r.vehicleId ?? <span style={{ color: '#475569' }}>—</span>}
                    </td>
                    <td>
                      {r.status === 'SERVED' && (
                        <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: 'rgba(16,185,129,0.15)', color: '#10b981' }}>
                          SERVED
                        </span>
                      )}
                      {r.status === 'REPAIRED_BY_GUARD' && (
                        <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: 'rgba(245,158,11,0.16)', color: '#f59e0b' }}>
                          REPAIRED
                        </span>
                      )}
                      {r.status === 'UNSERVED' && (
                        <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: 'rgba(244,63,94,0.16)', color: '#f43f5e' }}>
                          UNSERVED
                        </span>
                      )}
                    </td>
                    <td style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'monospace', maxWidth: 260 }}>
                      {r.status === 'REPAIRED_BY_GUARD' && r.proposedRoute.length >= 2 && (
                        <div style={{ color: '#f43f5e', textDecoration: 'line-through', fontSize: 10 }}>
                          {r.proposedRoute.join(' → ')}
                        </div>
                      )}
                      <div style={{ color: r.status === 'UNSERVED' ? '#475569' : '#e2e8f0' }}>
                        {r.route.length >= 2 ? r.route.join(' → ') : 'No feasible route'}
                      </div>
                    </td>
                    <td style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                      {r.status !== 'UNSERVED'
                        ? <><span style={{ color: '#00d4ff', fontWeight: 700 }}>{r.estimatedMinutes}m</span> <span style={{ color: '#475569' }}>/ {r.freeFlowMinutes}m</span></>
                        : <span style={{ color: '#475569' }}>—</span>}
                    </td>
                    <td style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                      {r.vehicleInitialSoc !== null && r.projectedPostTripSoc !== null ? (
                        <span style={{ color: lowSoc ? '#f59e0b' : '#10b981', fontWeight: 600 }}>
                          {r.vehicleInitialSoc}% → {r.projectedPostTripSoc}%{lowSoc ? ' ⚠' : ''}
                        </span>
                      ) : (
                        <span style={{ color: '#475569' }}>—</span>
                      )}
                    </td>
                    <td style={{ fontSize: 11, maxWidth: 240 }}>
                      {r.violations.length === 0 ? (
                        <span style={{ fontWeight: 700, color: '#10b981' }}>✓ PASSED</span>
                      ) : (
                        <span style={{ color: r.status === 'REPAIRED_BY_GUARD' ? '#f59e0b' : '#f43f5e' }}>
                          {r.violations.join('; ')}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {showOutputJson && (
          <pre style={{
            padding: 14, borderRadius: 10, background: 'rgba(0,0,0,0.45)',
            border: '1px solid rgba(255,255,255,0.08)', color: '#cbd5e1',
            fontSize: 11, fontFamily: 'monospace', maxHeight: 340, overflow: 'auto', margin: 0,
          }}>
            {fullExportPayload}
          </pre>
        )}
      </div>

      {/* ── Scenario Details, Text Alerts, Fleet & Requests ──────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20, alignItems: 'start' }}>
        <div className="glass-static" style={{ padding: '18px 20px' }}>
          <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#475569', marginBottom: 6 }}>Active Scenario</div>
          <h3 style={{ fontSize: 15, fontWeight: 700, color: '#f1f5f9', marginBottom: 4 }}>{scenario.name}</h3>
          <p style={{ fontSize: 12, color: '#64748b', lineHeight: 1.6, marginBottom: 14 }}>{scenario.description}</p>

          <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#475569', marginBottom: 8 }}>
            Disruptions ({scenario.disruptions.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 16 }}>
            {scenario.disruptions.map(d => (
              <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ flex: 1 }}><DisruptionDetail d={d} /></div>
                {isCustomMode && (
                  <button
                    onClick={() => removeDisruption(d.id)}
                    aria-label={`Remove ${d.id}`}
                    style={{ padding: 6, borderRadius: 6, border: 'none', background: 'rgba(244,63,94,0.12)', color: '#f43f5e', cursor: 'pointer' }}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>

          {scenario.textAlerts && scenario.textAlerts.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#f59e0b' }}>
                Unstructured Text Alerts (NLP Required)
              </div>
              {scenario.textAlerts.map((alert, i) => (
                <div key={i} style={{
                  padding: '8px 12px', borderRadius: 8,
                  background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)',
                  display: 'flex', gap: 8, alignItems: 'center', fontSize: 11, color: '#f59e0b', fontStyle: 'italic',
                }}>
                  <Radio size={14} color="#f59e0b" style={{ flexShrink: 0 }} />
                  <span>{alert}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="glass-static" style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#475569', marginBottom: 8 }}>
              Electric Vehicle Fleet &amp; SoC ({scenario.numVehicles} vehicles)
            </div>
            <FleetPanel scenario={scenario} />
          </div>

          <div>
            <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#475569', marginBottom: 8 }}>
              Transport Requests ({scenario.requests.length})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {scenario.requests.map(r => {
                const pMeta = PRIORITY_COLOR[r.priority] ?? PRIORITY_COLOR[3];
                return (
                  <div key={r.id} style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '7px 12px', borderRadius: 8,
                    background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)',
                    gap: 8,
                  }}>
                    <code style={{ fontSize: 11, fontWeight: 700, color: '#475569', flexShrink: 0 }}>{r.id}</code>
                    <span style={{ fontSize: 12, color: '#94a3b8', flex: 1, display:'flex', alignItems:'center', gap:4 }}>
                      <Navigation size={10} strokeWidth={2} color="#475569" /> {r.origin} → {r.destination}
                    </span>
                    <span style={{ fontSize: 10, color: '#64748b', display:'flex', alignItems:'center', gap:3 }}>
                      <Users size={10} strokeWidth={2} /> {r.passengers}
                    </span>
                    <span style={{ fontSize: 10, color: '#64748b', display:'flex', alignItems:'center', gap:3 }}>
                      <Clock size={10} strokeWidth={2} /> t={r.time}s
                    </span>
                    <span style={{
                      fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999,
                      background: `${pMeta.color}18`, color: pMeta.color,
                      flexShrink: 0,
                    }}>{pMeta.label}</span>
                    {isCustomMode && (
                      <button
                        onClick={() => removeRequest(r.id)}
                        aria-label={`Remove ${r.id}`}
                        style={{ padding: 4, borderRadius: 6, border: 'none', background: 'rgba(244,63,94,0.12)', color: '#f43f5e', cursor: 'pointer' }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
