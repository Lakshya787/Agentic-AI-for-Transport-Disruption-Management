'use client';
import { useRef, useEffect } from 'react';
import { Scenario, NODES, EDGES } from '@/lib/data';
import { edgeKey, simulateControllerRoutes, SimController, SimulatedControllerOutput } from '@/lib/simEngine';

export type { SimController };

interface Props {
  scenario: Scenario;
  playing: boolean;
  controller?: SimController;
  canvasSize?: number;
  simOutput?: SimulatedControllerOutput;
}

const NODE_POS: Record<string, { x: number; y: number }> = {};
for (let i = 0; i < 16; i++) {
  NODE_POS[`N${i}`] = { x: i % 4, y: Math.floor(i / 4) };
}
['A','B','C','D'].forEach((r, ri) => {
  [0,1,2,3].forEach(ci => { NODE_POS[`${r}${ci}`] = { x: ci, y: ri }; });
});

const VEHICLE_POSITIONS: Record<string, string> = {
  V0: 'A0', V1: 'A3', V2: 'B0', V3: 'B3', V4: 'D0', V5: 'C0',
  V001: 'A0', V002: 'A3', V003: 'B0', V004: 'B3', V005: 'D0', V006: 'C0',
  V007: 'A1', V008: 'B1', V009: 'C1', V010: 'D1',
};

const VEHICLE_COLORS = ['#00d4ff','#10b981','#f59e0b','#8b5cf6','#f43f5e','#06b6d4'];

export default function NetworkCanvas({
  scenario,
  playing,
  controller = 'B3',
  canvasSize = 380,
  simOutput: simOutputProp,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let animId = 0;
    const pad = Math.round(canvasSize * 0.12);
    const cell = (canvasSize - 2 * pad) / 3;
    const gridXY = (x: number, y: number) => ({ cx: pad + x * cell, cy: pad + y * cell });

    const closedEdges    = new Set<string>();
    const congestedEdges = new Set<string>();
    const congestFactor  = new Map<string, number>();
    const brokenVehicles = new Set<string>();

    scenario.disruptions.forEach(d => {
      if (d.edge) {
        const key = edgeKey(d.edge[0], d.edge[1]);
        if (d.type === 'road_closure') closedEdges.add(key);
        if (d.type === 'congestion') {
          congestedEdges.add(key);
          congestFactor.set(key, d.congestionFactor ?? 1);
        }
      }
      if (d.type === 'vehicle_breakdown' && d.vehicleId) {
        brokenVehicles.add(d.vehicleId);
      }
    });

    const simOutput = simOutputProp ?? simulateControllerRoutes(scenario, controller);
    const routeColor =
      controller === 'B1' ? '#00d4ff' : controller === 'B2' ? '#f59e0b' : '#8b5cf6';

    const draw = (t: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // ── Draw edges ──────────────────────────────────────────────────────────
      EDGES.forEach(([a, b]) => {
        const posA = NODE_POS[a];
        const posB = NODE_POS[b];
        if (!posA || !posB) return;
        const key = edgeKey(a, b);
        const pa = gridXY(posA.x, posA.y);
        const pb = gridXY(posB.x, posB.y);

        ctx.beginPath();
        ctx.moveTo(pa.cx, pa.cy);
        ctx.lineTo(pb.cx, pb.cy);

        if (closedEdges.has(key)) {
          ctx.strokeStyle = '#f43f5e';
          ctx.lineWidth   = 2.5;
          ctx.setLineDash([7, 5]);
          ctx.globalAlpha = 0.95;
        } else if (congestedEdges.has(key)) {
          const factor = congestFactor.get(key) ?? 1;
          ctx.strokeStyle = factor >= 4 ? '#ef4444' : '#f59e0b';
          ctx.lineWidth   = 2.5;
          ctx.setLineDash([]);
          ctx.globalAlpha = 0.85;
        } else {
          ctx.strokeStyle = 'rgba(0,212,255,0.20)';
          ctx.lineWidth   = 1.5;
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;

        if (congestedEdges.has(key)) {
          const mx = (pa.cx + pb.cx) / 2;
          const my = (pa.cy + pb.cy) / 2;
          const factor = congestFactor.get(key) ?? 1;
          ctx.fillStyle = factor >= 4 ? '#ef4444' : '#f59e0b';
          ctx.font = 'bold 9px Inter, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(`×${factor}`, mx, my - 5);
        }

        if (closedEdges.has(key)) {
          const mx = (pa.cx + pb.cx) / 2;
          const my = (pa.cy + pb.cy) / 2;
          ctx.fillStyle = '#f43f5e';
          ctx.font = 'bold 10px Inter, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('✕', mx, my + 4);
        }
      });

      // ── Draw road-following request polylines ───────────────────────────────
      simOutput.requests.forEach((reqOut, i) => {
        const path = reqOut.proposedRoute.length >= 2 ? reqOut.proposedRoute : reqOut.route;
        if (!path || path.length < 2) return;

        const hitsClosedEdge = reqOut.closedEdgeHits.length > 0;
        const alpha = playing ? 0.5 : 0.28 + 0.1 * Math.sin(t / 800 + i);
        const pathColor = hitsClosedEdge
          ? '#f43f5e'
          : reqOut.priority === 1
            ? '#f43f5e'
            : routeColor;

        ctx.globalAlpha = alpha;
        ctx.beginPath();
        path.forEach((nodeId, idx) => {
          const p = NODE_POS[nodeId];
          if (!p) return;
          const { cx, cy } = gridXY(p.x, p.y);
          if (idx === 0) ctx.moveTo(cx, cy);
          else ctx.lineTo(cx, cy);
        });
        ctx.strokeStyle = pathColor;
        ctx.lineWidth = playing ? 2.2 : 1.6;
        ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      });

      // ── Draw route animation along grid edges (if playing) ──────────────────
      if (playing) {
        simOutput.requests.forEach((reqOut, i) => {
          const path = reqOut.proposedRoute.length >= 2 ? reqOut.proposedRoute : reqOut.route;
          if (!path || path.length < 2) return;
          const segCount = path.length - 1;
          const progress = ((t / (segCount * 650) + i * 0.28) % 1);
          const scaled = progress * segCount;
          const segIdx = Math.min(Math.floor(scaled), segCount - 1);
          const segFrac = scaled - segIdx;

          const pStart = NODE_POS[path[segIdx]];
          const pEnd = NODE_POS[path[segIdx + 1]];
          if (!pStart || !pEnd) return;
          const pa = gridXY(pStart.x, pStart.y);
          const pb = gridXY(pEnd.x, pEnd.y);
          const vx = pa.cx + (pb.cx - pa.cx) * segFrac;
          const vy = pa.cy + (pb.cy - pa.cy) * segFrac;

          const onClosedEdge = closedEdges.has(edgeKey(path[segIdx], path[segIdx + 1]));
          const dotColor = onClosedEdge
            ? '#f43f5e'
            : reqOut.priority === 1
              ? '#f43f5e'
              : routeColor;

          ctx.beginPath();
          ctx.arc(vx, vy, 5.5, 0, Math.PI * 2);
          ctx.fillStyle = dotColor;
          ctx.shadowBlur = 12;
          ctx.shadowColor = dotColor;
          ctx.fill();
          ctx.shadowBlur = 0;

          ctx.beginPath();
          ctx.arc(vx, vy, 9, 0, Math.PI * 2);
          ctx.strokeStyle = `${dotColor}55`;
          ctx.lineWidth = 1;
          ctx.stroke();
        });
      }

      // ── Draw nodes ──────────────────────────────────────────────────────────
      NODES.forEach(n => {
        const pos = NODE_POS[n];
        if (!pos) return;
        const { cx, cy } = gridXY(pos.x, pos.y);

        const isOrigin = scenario.requests.some(r => r.origin === n);
        const isDest   = scenario.requests.some(r => r.destination === n);
        const isHospital = (n === 'D3' || n === 'N15');
        const accent = isHospital ? '#f43f5e' : isDest ? '#10b981' : isOrigin ? '#f59e0b' : '#00d4ff';

        if (isOrigin || isDest || isHospital) {
          const pulse = 0.5 + 0.5 * Math.sin(t / 500);
          ctx.beginPath();
          ctx.arc(cx, cy, 13 + pulse * 3, 0, Math.PI * 2);
          ctx.strokeStyle = `${accent}30`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(cx, cy, 8.5, 0, Math.PI * 2);
        ctx.fillStyle = isOrigin || isDest || isHospital
          ? `${accent}20`
          : 'rgba(0,212,255,0.06)';
        ctx.shadowBlur = isHospital ? 10 : 0;
        ctx.shadowColor = accent;
        ctx.fill();
        ctx.shadowBlur = 0;

        ctx.beginPath();
        ctx.arc(cx, cy, 8.5, 0, Math.PI * 2);
        ctx.strokeStyle = accent;
        ctx.lineWidth = isOrigin || isDest || isHospital ? 2 : 1;
        ctx.stroke();

        ctx.fillStyle = isOrigin || isDest || isHospital ? accent : '#475569';
        ctx.font = '9px Inter, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(n, cx, cy + 20);
      });

      // ── Draw parked vehicle dots ────────────────────────────────────────────
      if (!playing) {
        const vehicleIds = ['V001','V002','V003','V004','V005','V006','V007','V008','V009','V010',
                            'V0','V1','V2','V3','V4','V5'];
        const nodeVehicles: Record<string, string[]> = {};
        vehicleIds.forEach(vid => {
          const pos = VEHICLE_POSITIONS[vid];
          if (pos && NODE_POS[pos]) {
            if (!nodeVehicles[pos]) nodeVehicles[pos] = [];
            nodeVehicles[pos].push(vid);
          }
        });

        Object.entries(nodeVehicles).forEach(([node, vids]) => {
          const pos = NODE_POS[node];
          if (!pos) return;
          const { cx, cy } = gridXY(pos.x, pos.y);
          vids.forEach((vid, idx) => {
            const isBroken = brokenVehicles.has(vid);
            const angle = (idx / vids.length) * Math.PI * 2;
            const rx = cx + Math.cos(angle) * 15;
            const ry = cy + Math.sin(angle) * 15;
            ctx.beginPath();
            ctx.arc(rx, ry, 3.5, 0, Math.PI * 2);
            ctx.fillStyle = isBroken ? '#f43f5e' : VEHICLE_COLORS[idx % VEHICLE_COLORS.length];
            ctx.globalAlpha = isBroken ? 0.5 : 0.85;
            ctx.fill();
            ctx.globalAlpha = 1;
            if (isBroken) {
              ctx.font = '8px Inter';
              ctx.fillStyle = '#f43f5e';
              ctx.textAlign = 'center';
              ctx.fillText('✕', rx, ry + 3);
            }
          });
        });
      }

      animId = requestAnimationFrame(draw);
    };

    animId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(animId);
  }, [scenario, playing, controller, canvasSize, simOutputProp]);

  return (
    <canvas
      ref={canvasRef}
      width={canvasSize}
      height={canvasSize}
      style={{ display: 'block', width: '100%', height: 'auto', maxWidth: canvasSize, margin: '0 auto' }}
    />
  );
}
