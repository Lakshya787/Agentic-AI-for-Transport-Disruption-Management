'use client';
import { useState } from 'react';
import { Microscope, Route, Battery, Siren, Shield, TrendingUp, CheckCircle2, XCircle, AlertTriangle, Info } from 'lucide-react';
import { EXPLAINABILITY_CASES, ExplainabilityCase, VIOLATION_BREAKDOWN } from '@/lib/data';

// ── Static explainability data derived from explainability.py logic ───────────
// Source: build_decision_explanation() in explainability.py

const DIMENSION_META = [
  {
    num: 1,
    icon: Route,
    color: '#00d4ff',
    dim: 'rgba(0,212,255,0.08)',
    title: 'Incident & Closure Rationale',
    subtitle: 'Naive path vs. disrupted graph. Which segments are blocked and why.',
    pyRef: 'dimensions["incident_reasoning"]',
  },
  {
    num: 2,
    icon: Battery,
    color: '#10b981',
    dim: 'rgba(16,185,129,0.08)',
    title: 'Energy & Range Feasibility Proof',
    subtitle: 'Battery consumption calculation with 15% safety buffer margin.',
    pyRef: 'dimensions["energy_proof"]',
  },
  {
    num: 3,
    icon: Siren,
    color: '#f59e0b',
    dim: 'rgba(245,158,11,0.08)',
    title: 'Priority Triage & Arbitration',
    subtitle: 'Emergency vs standard priority weighting. Vehicle allocation justification.',
    pyRef: 'dimensions["triage_arbitration"]',
  },
  {
    num: 4,
    icon: TrendingUp,
    color: '#8b5cf6',
    dim: 'rgba(139,92,246,0.08)',
    title: 'Detour Efficiency vs Naive Route',
    subtitle: 'Comparison of detour path time vs free-flow shortest path time.',
    pyRef: 'dimensions["detour_efficiency"]',
  },
  {
    num: 5,
    icon: Shield,
    color: '#f43f5e',
    dim: 'rgba(244,63,94,0.08)',
    title: 'Deterministic Safety Guard Audit',
    subtitle: 'Formal invariant certificate: topology, SoC, capacity, concurrency.',
    pyRef: 'dimensions["safety_audit_certificate"]',
  },
];

// Per-controller audit summary table
const CONTROLLER_AUDIT = [
  {
    id: 'B1', label: 'B1 — Rule-Based', color: '#00d4ff',
    dim1: 'Blocked naive path detected via graph diff only. No text alert parsing.',
    dim2: 'SoC check skipped — vehicles assumed always available.',
    dim3: 'No priority differentiation — FIFO dispatch only.',
    dim4: 'Detour found by Dijkstra on structured edges only.',
    dim5: '6 topological violations pre-guard. All 0 post-guard (SOP fallback triggered).',
  },
  {
    id: 'B2', label: 'B2 — Single-LLM', color: '#f59e0b',
    dim1: 'LLM infers disruptions from full context in one pass. High hallucination risk on complex L4–L5.',
    dim2: 'SoC verified by tool_check_battery() after LLM route proposal.',
    dim3: 'Emergency priority recognized but inconsistently applied under token pressure.',
    dim4: 'Detour paths generally valid; 33 topological violations show LLM sometimes proposes closed roads.',
    dim5: '35 pre-guard violations (topo:33, soc:2). All 0 post-guard.',
  },
  {
    id: 'B3', label: 'B3 — Multi-Agent', color: '#8b5cf6',
    dim1: 'Traffic Agent (LLM 1) specializes in parsing closures + text alerts. Lowest topo violations (4).',
    dim2: 'Fleet Agent (LLM 2) performs explicit battery triage; 15 SoC violations still intercepted by guard.',
    dim3: 'Coordinator (LLM 3) balances priority against available capacity after Fleet Agent proposes.',
    dim4: 'Routing Tool (Dijkstra) guarantees shortest feasible detour — no LLM hallucination on paths.',
    dim5: '19 pre-guard violations. All 0 post-guard. Coordinator architecture reduces overall conflict.',
  },
];

export default function ExplainabilityPage() {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const activeCase: ExplainabilityCase = EXPLAINABILITY_CASES[selectedIdx] ?? EXPLAINABILITY_CASES[0];

  const isRepaired = activeCase.safetyCertificate.status === 'INTERCEPTED_AND_REPAIRED';
  const isEmergency = activeCase.triageArbitration.priorityTier === 'EMERGENCY_HOSPITAL';
  const isLowReserve = activeCase.energyProof.projectedPostTripSoc < 5;
  const overheadMin = Math.max(0, activeCase.detourEfficiency.chosenMinutes - activeCase.detourEfficiency.freeFlowMinutes);

  return (
    <div style={{ maxWidth: 1280, margin: '0 auto', padding: '40px 24px', display: 'flex', flexDirection: 'column', gap: 48 }}>

      {/* Header */}
      <div>
        <div className="section-label">Decision Audit</div>
        <h1 style={{ fontSize: 28, fontWeight: 800, color: '#f1f5f9', marginBottom: 8 }}>Explainability &amp; Causality</h1>
        <p style={{ color: '#64748b', fontSize: 14, maxWidth: 720, lineHeight: 1.6 }}>
          Every dispatch decision is decomposed into 5 human-auditable dimensions based on{' '}
          <code style={{ color: '#00d4ff', fontSize: 12 }}>explainability.py:build_decision_explanation()</code>.
          Each dimension is independently verifiable and grounded in the disrupted graph state.
        </p>
      </div>

      {/* 5-Dimension Overview */}
      <section>
        <h2 style={{ fontSize: 18, fontWeight: 700, color: '#f1f5f9', marginBottom: 20, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Microscope size={18} color="#00d4ff" strokeWidth={2} />
          The 5 Explainability Dimensions
        </h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: 16 }}>
          {DIMENSION_META.map(({ num, icon: Icon, color, dim, title, subtitle, pyRef }) => (
            <div key={num} className="glass" style={{ padding: '20px 22px', borderLeft: `3px solid ${color}`, position: 'relative', overflow: 'hidden' }}>
              <div style={{ position: 'absolute', bottom: -20, right: -20, width: 70, height: 70, borderRadius: '50%', background: `${color}18`, filter: 'blur(16px)', pointerEvents: 'none' }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                <div style={{ width: 36, height: 36, borderRadius: 10, background: dim, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Icon size={17} color={color} strokeWidth={2} />
                </div>
                <div>
                  <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color }}>Dimension {num}</span>
                  <div style={{ fontSize: 13, fontWeight: 700, color: '#f1f5f9', lineHeight: 1.3 }}>{title}</div>
                </div>
              </div>
              <p style={{ fontSize: 12, color: '#64748b', lineHeight: 1.6, marginBottom: 8 }}>{subtitle}</p>
              <code style={{ fontSize: 10, color: '#334155', background: 'rgba(255,255,255,0.03)', padding: '3px 8px', borderRadius: 4 }}>{pyRef}</code>
            </div>
          ))}
        </div>
      </section>

      {/* Real Audit Cases from EXPLAINABILITY_CASES */}
      <section>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16, marginBottom: 20 }}>
          <div>
            <h2 style={{ fontSize: 18, fontWeight: 700, color: '#f1f5f9', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Info size={18} color="#8b5cf6" strokeWidth={2} />
              Dispatch Audit Trace — {activeCase.scenarioName}, Request {activeCase.requestId}
            </h2>
            <p style={{ fontSize: 13, color: '#64748b' }}>
              {activeCase.requestId}: {activeCase.origin} → {activeCase.destination} · {activeCase.passengers} passenger{activeCase.passengers !== 1 ? 's' : ''} · Vehicle {activeCase.vehicleId}
              {isRepaired ? ' (rerouted by the guard)' : ''}
            </p>
          </div>

          {/* Case Selector */}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {EXPLAINABILITY_CASES.map((c, idx) => {
              const active = idx === selectedIdx;
              const repaired = c.safetyCertificate.status === 'INTERCEPTED_AND_REPAIRED';
              const lowSoc = c.energyProof.projectedPostTripSoc < 5;
              return (
                <button
                  key={c.id}
                  id={`case-${c.id.toLowerCase()}`}
                  onClick={() => setSelectedIdx(idx)}
                  style={{
                    padding: '8px 14px',
                    borderRadius: 10,
                    border: active ? '1px solid rgba(0,212,255,0.45)' : '1px solid rgba(255,255,255,0.08)',
                    background: active ? 'rgba(0,212,255,0.12)' : 'rgba(255,255,255,0.03)',
                    cursor: 'pointer',
                    textAlign: 'left',
                    fontFamily: 'Inter, sans-serif',
                    transition: 'all 0.2s ease',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: active ? '#00d4ff' : '#e2e8f0' }}>
                      {c.scenarioId} · {c.requestId}
                    </span>
                    {repaired && (
                      <span style={{ fontSize: 9, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: 'rgba(245,158,11,0.16)', color: '#f59e0b' }}>
                        REPAIRED
                      </span>
                    )}
                    {lowSoc && (
                      <span style={{ fontSize: 9, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: 'rgba(245,158,11,0.16)', color: '#f59e0b' }}>
                        &lt;5% SoC
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 10, color: '#64748b' }}>
                    {c.origin} → {c.destination} · {c.vehicleId}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>

          {/* Dim 1: Incident */}
          <div className="glass-static" style={{ padding: '18px 22px', borderLeft: '3px solid #00d4ff' }}>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#00d4ff', marginBottom: 8 }}>
              1 · Incident &amp; Closure Rationale
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: isRepaired ? 'repeat(3, 1fr)' : '1fr 1fr', gap: 16, fontSize: 12, color: '#94a3b8' }}>
              <div>
                <div style={{ fontSize: 10, color: '#475569', marginBottom: 4 }}>NAIVE SHORTEST PATH (G_original)</div>
                <code style={{ color: activeCase.incidentReasoning.blockedSegments.length > 0 ? '#f43f5e' : '#94a3b8' }}>
                  {activeCase.incidentReasoning.naivePath.join(' → ')}
                </code>
                {activeCase.incidentReasoning.blockedSegments.length > 0 ? (
                  <div style={{ marginTop: 4, color: '#f43f5e', fontSize: 11 }}>
                    ⚠ Blocked segments: {activeCase.incidentReasoning.blockedSegments.map(([u, v]) => `(${u}↔${v})`).join(', ')}
                  </div>
                ) : (
                  <div style={{ marginTop: 4, color: '#10b981', fontSize: 11 }}>
                    ✓ Naive path unobstructed; routed to avoid text-alert corridor
                  </div>
                )}
              </div>

              {isRepaired && (
                <div>
                  <div style={{ fontSize: 10, color: '#475569', marginBottom: 4 }}>PROPOSED B1 ROUTE (INTERCEPTED)</div>
                  <code style={{ color: '#f59e0b' }}>{activeCase.proposedRoute.join(' → ')}</code>
                  <div style={{ marginTop: 4, color: '#f59e0b', fontSize: 11 }}>
                    ✕ Rejected by guard · Vehicle {activeCase.vehicleId} rerouted by the guard
                  </div>
                </div>
              )}

              <div>
                <div style={{ fontSize: 10, color: '#475569', marginBottom: 4 }}>
                  {isRepaired ? 'GUARD-REPAIRED ROUTE (G_disrupted)' : 'SELECTED ROUTE (G_disrupted)'}
                </div>
                <code style={{ color: '#10b981' }}>{activeCase.selectedRoute.join(' → ')}</code>
                <div style={{ marginTop: 4, color: '#10b981', fontSize: 11 }}>
                  ✓ All edges open in disrupted graph ({activeCase.detourEfficiency.chosenMinutes.toFixed(1)} min)
                </div>
              </div>
            </div>
            {activeCase.incidentReasoning.linkedTextAlert && (
              <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.2)', fontSize: 11, color: '#f59e0b', fontStyle: 'italic' }}>
                📡 Linked Text Advisory: {activeCase.incidentReasoning.linkedTextAlert}
              </div>
            )}
          </div>

          {/* Dim 2: Energy */}
          <div
            className="glass-static"
            style={{
              padding: '18px 22px',
              borderLeft: `3px solid ${isLowReserve ? '#f59e0b' : '#10b981'}`,
              ...(isLowReserve ? {
                background: 'rgba(245,158,11,0.06)',
                borderTop: '1px solid rgba(245,158,11,0.28)',
                borderRight: '1px solid rgba(245,158,11,0.28)',
                borderBottom: '1px solid rgba(245,158,11,0.28)',
              } : {}),
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 12, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: isLowReserve ? '#f59e0b' : '#10b981', display: 'flex', alignItems: 'center', gap: 6 }}>
                {isLowReserve && <AlertTriangle size={13} color="#f59e0b" strokeWidth={2.5} />}
                2 · Energy &amp; Range Feasibility Proof
              </div>
              {isLowReserve && (
                <span style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6,
                  padding: '4px 10px', borderRadius: 999, fontSize: 11, fontWeight: 700,
                  background: 'rgba(245,158,11,0.16)', color: '#f59e0b', border: '1px solid rgba(245,158,11,0.35)',
                }}>
                  <AlertTriangle size={12} color="#f59e0b" strokeWidth={2.5} />
                  LOW RESERVE WARNING (&lt;5% post-trip SoC)
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
              {[
                { label: 'Initial SoC', value: `${activeCase.energyProof.initialSoc}%`, color: '#10b981' },
                { label: `Needed (${activeCase.detourEfficiency.chosenMinutes.toFixed(1)}m × 1.0% × 1.15)`, value: `${activeCase.energyProof.requiredSocWithBuffer}%`, color: '#f59e0b' },
                { label: 'Post-trip Reserve', value: `${activeCase.energyProof.projectedPostTripSoc}%`, color: isLowReserve ? '#f59e0b' : '#00d4ff' },
              ].map(({ label, value, color }) => (
                <div key={label}>
                  <div style={{ fontSize: 10, color: '#475569', marginBottom: 2 }}>{label}</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color }}>{value}</div>
                </div>
              ))}
              <div style={{
                marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8,
                padding: '8px 16px', borderRadius: 999,
                background: activeCase.energyProof.verdict === 'VERIFIED_FEASIBLE'
                  ? (isLowReserve ? 'rgba(245,158,11,0.12)' : 'rgba(16,185,129,0.1)')
                  : 'rgba(244,63,94,0.12)',
                border: activeCase.energyProof.verdict === 'VERIFIED_FEASIBLE'
                  ? (isLowReserve ? '1px solid rgba(245,158,11,0.35)' : '1px solid rgba(16,185,129,0.25)')
                  : '1px solid rgba(244,63,94,0.35)',
              }}>
                {activeCase.energyProof.verdict === 'VERIFIED_FEASIBLE'
                  ? (isLowReserve
                      ? <AlertTriangle size={14} color="#f59e0b" strokeWidth={2.5} />
                      : <CheckCircle2 size={14} color="#10b981" strokeWidth={2.5} />)
                  : <XCircle size={14} color="#f43f5e" strokeWidth={2.5} />
                }
                <span style={{
                  fontSize: 12, fontWeight: 700,
                  color: activeCase.energyProof.verdict === 'VERIFIED_FEASIBLE'
                    ? (isLowReserve ? '#f59e0b' : '#10b981')
                    : '#f43f5e',
                }}>
                  {activeCase.energyProof.verdict}
                </span>
              </div>
            </div>
          </div>

          {/* Dim 3: Triage */}
          <div className="glass-static" style={{ padding: '18px 22px', borderLeft: '3px solid #f59e0b' }}>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#f59e0b', marginBottom: 8 }}>
              3 · Priority Triage &amp; Arbitration
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{
                padding: '4px 12px', borderRadius: 999, fontSize: 11, fontWeight: 700,
                background: isEmergency ? 'rgba(244,63,94,0.16)' : 'rgba(100,116,139,0.15)',
                color: isEmergency ? '#f43f5e' : '#94a3b8',
                border: isEmergency ? '1px solid rgba(244,63,94,0.3)' : 'none',
              }}>
                {activeCase.triageArbitration.priorityTier} (Weight = {activeCase.triageArbitration.weight.toFixed(1)})
              </span>
              <span style={{ fontSize: 12, color: '#94a3b8', lineHeight: 1.5 }}>
                {activeCase.triageArbitration.justification}
              </span>
            </div>
          </div>

          {/* Dim 4: Detour */}
          <div className="glass-static" style={{ padding: '18px 22px', borderLeft: '3px solid #8b5cf6' }}>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#8b5cf6', marginBottom: 12 }}>
              4 · Detour Efficiency vs Naive Route
            </div>
            <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: 10, color: '#475569' }}>Free-flow (naive)</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: '#94a3b8' }}>{activeCase.detourEfficiency.freeFlowMinutes.toFixed(1)} min</div>
              </div>
              <div style={{ fontSize: 20, color: '#334155' }}>→</div>
              <div>
                <div style={{ fontSize: 10, color: '#475569' }}>Chosen route</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: '#8b5cf6' }}>{activeCase.detourEfficiency.chosenMinutes.toFixed(1)} min</div>
              </div>
              <div style={{ padding: '4px 12px', borderRadius: 999, background: 'rgba(139,92,246,0.1)', border: '1px solid rgba(139,92,246,0.25)', fontSize: 12, fontWeight: 700, color: '#8b5cf6' }}>
                +{overheadMin.toFixed(1)} min overhead ({activeCase.detourEfficiency.overheadPercent.toFixed(1)}%)
              </div>
            </div>
          </div>

          {/* Dim 5: Safety Audit */}
          <div className="glass-static" style={{ padding: '18px 22px', borderLeft: '3px solid #f43f5e' }}>
            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#f43f5e', marginBottom: 12 }}>
              5 · Deterministic Safety Guard Audit Certificate
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
              <div style={{
                display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderRadius: 10, width: 'fit-content',
                background: isRepaired ? 'rgba(245,158,11,0.1)' : 'rgba(16,185,129,0.08)',
                border: isRepaired ? '1px solid rgba(245,158,11,0.3)' : '1px solid rgba(16,185,129,0.2)',
              }}>
                <Shield size={15} color={isRepaired ? '#f59e0b' : '#10b981'} strokeWidth={2.5} />
                <span style={{ fontSize: 13, fontWeight: 700, color: isRepaired ? '#f59e0b' : '#10b981' }}>
                  {activeCase.safetyCertificate.status}
                </span>
              </div>
              {isRepaired && (
                <span style={{
                  fontSize: 11, fontWeight: 600, padding: '6px 12px', borderRadius: 999,
                  background: 'rgba(0,212,255,0.08)', border: '1px solid rgba(0,212,255,0.2)', color: '#00d4ff',
                }}>
                  Vehicle {activeCase.vehicleId} kept — rerouted by the guard
                </span>
              )}
            </div>

            {activeCase.safetyCertificate.violationIntercepted && (
              <div style={{ marginBottom: 12, padding: '8px 12px', borderRadius: 8, background: 'rgba(244,63,94,0.08)', border: '1px solid rgba(244,63,94,0.2)', fontSize: 11, color: '#fda4af', lineHeight: 1.5 }}>
                <strong>Intercepted Violation:</strong> {activeCase.safetyCertificate.violationIntercepted}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {[
                [
                  'Topological',
                  isRepaired
                    ? `B1 proposal intercepted; Vehicle ${activeCase.vehicleId} rerouted by the guard onto verified open edges`
                    : `All ${activeCase.selectedRoute.length - 1} route edges confirmed open in disrupted graph`,
                ],
                ['SoC Feasibility', `SoC ${activeCase.energyProof.initialSoc}% ≥ ${activeCase.energyProof.requiredSocWithBuffer}% required (route_min × 1.0% × 1.15)`],
                ['Capacity', activeCase.safetyCertificate.capacityCheck],
                ['Concurrency', activeCase.safetyCertificate.concurrencyCheck],
              ].map(([label, detail]) => (
                <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
                  <CheckCircle2 size={13} color="#10b981" strokeWidth={2.5} style={{ flexShrink: 0 }} />
                  <span style={{ color: '#475569', fontWeight: 600, minWidth: 100 }}>{label}:</span>
                  <span style={{ color: '#94a3b8' }}>{detail}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Per-controller audit summary */}
      <section>
        <h2 style={{ fontSize: 18, fontWeight: 700, color: '#f1f5f9', marginBottom: 20 }}>
          Controller Explainability Audit — B1 vs B2 vs B3
        </h2>
        <div className="glass-static" style={{ padding: 0, overflow: 'hidden' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Dimension</th>
                <th style={{ color: '#00d4ff' }}>B1 Rule-Based</th>
                <th style={{ color: '#f59e0b' }}>B2 Single-LLM</th>
                <th style={{ color: '#8b5cf6' }}>B3 Multi-Agent</th>
              </tr>
            </thead>
            <tbody>
              {(['dim1','dim2','dim3','dim4','dim5'] as const).map((dk, i) => (
                <tr key={dk}>
                  <td style={{ fontWeight: 600, color: '#64748b', fontSize: 11, whiteSpace: 'nowrap' }}>
                    {DIMENSION_META[i].title.split('&')[0].trim()}
                  </td>
                  {CONTROLLER_AUDIT.map(c => (
                    <td key={c.id} style={{ fontSize: 11, color: '#94a3b8', lineHeight: 1.5 }}>{c[dk]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Violation breakdown */}
      <section>
        <h2 style={{ fontSize: 18, fontWeight: 700, color: '#f1f5f9', marginBottom: 20 }}>
          Pre-Guard vs Post-Guard Violations
        </h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
          {VIOLATION_BREAKDOWN.map(c => {
            const total = c.topo + c.soc + c.cap + c.dup;
            return (
              <div key={c.controller} className="glass" style={{ padding: '20px 22px', borderTop: `2px solid ${c.color}` }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: c.color, marginBottom: 16 }}>{c.controller}</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
                  {[
                    { label: 'Topological', val: c.topo, color: '#f43f5e' },
                    { label: 'SoC Deficit',  val: c.soc,  color: '#f59e0b' },
                    { label: 'Capacity',     val: c.cap,  color: '#8b5cf6' },
                    { label: 'Concurrency',  val: c.dup,  color: '#00d4ff' },
                  ].map(({ label, val, color: vc }) => (
                    <div key={label} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                      <span style={{ color: '#64748b' }}>{label}</span>
                      <span style={{ fontWeight: 700, color: val > 0 ? vc : '#334155' }}>{val}</span>
                    </div>
                  ))}
                  <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 8, display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                    <span style={{ color: '#94a3b8', fontWeight: 700 }}>Total pre-guard</span>
                    <span style={{ fontWeight: 800, color: total > 0 ? '#f59e0b' : '#10b981' }}>{total}</span>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderRadius: 8, background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.2)' }}>
                  <Shield size={13} color="#10b981" strokeWidth={2.5} />
                  <span style={{ fontSize: 11, fontWeight: 700, color: '#10b981' }}>Post-guard: {c.postGuard} violations</span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

    </div>
  );
}
