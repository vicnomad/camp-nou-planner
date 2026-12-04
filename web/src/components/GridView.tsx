"use client";

import { useState, useCallback, useMemo, useEffect, useRef, type MutableRefObject } from "react";
import { db } from "@/lib/firebase";
import { doc, setDoc, getDoc, deleteDoc } from "firebase/firestore";
import type { Department, Employee, SolveResult, ScheduleEntry, CoverageSlot, DayKey, StoreHours, EventCatalogItem } from "@/lib/types";
import { DAYS_KEYS, DAY_LABELS, DAY_SHORT } from "@/lib/types";
import { weekLabel, weekIsoId } from "@/lib/week";
import { weekComplSplit, restHours } from "@/lib/weekCompl";
import { mergeSchedule, editedDays, editedDaysOf, hasEdits, applyAbsences, absenceDays, type ScheduleEdits } from "@/lib/schedule";
import { printA3 } from "@/lib/printA3";
import type { WeekOverride } from "@/app/page";
import { contractDist } from "@/lib/contract";

const SOLVER_URL = process.env.NEXT_PUBLIC_SOLVER_URL || "https://camp-nou-engine.vercel.app";

interface WeekEvent { type: "match" | "inventory"; close?: string; extra?: { from: string; to: string; min: number; max: number }; }

interface Props {
  department: Department; employees: Employee[]; allEmployees: Employee[];
  weekOverrides: Record<string, WeekOverride>;
  schedule: SolveResult | null; onSchedule: (r: SolveResult | null) => void;
  scheduleEdits: ScheduleEdits; onScheduleEditsChange: (e: ScheduleEdits) => void;
  showToast: (msg: string) => void; generateRef: MutableRefObject<(() => void) | null>;
  weekMonday: string;
  storeBilling: Record<string, number>;
  storeEvents: Record<string, string>;
  onSaveStoreEvents: (se: Record<string, string>) => void;
  eventCatalog: EventCatalogItem[];
  storeClosed: Record<string, boolean>;
  onSaveStoreClosed: (sc: Record<string, boolean>) => void;
}

function hh(m: number) { const x=((m%1440)+1440)%1440; return String(Math.floor(x/60)).padStart(2,"0")+":"+String(x%60).padStart(2,"0"); }
function tm(t: string) { const [h,m]=t.split(":").map(Number); return h*60+m; }
function initials(name: string) { return name.split(",")[0].slice(0,2).toUpperCase(); }
function stadiumColor(hex: string): string {
  // Color de estadio = complementario del color del departamento (siempre distinto), vívido.
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "#2563eb";
  const n = parseInt(m[1], 16);
  let r = ((n>>16)&255)/255, g = ((n>>8)&255)/255, b = (n&255)/255;
  const max = Math.max(r,g,b), min = Math.min(r,g,b), d = max-min, L = (max+min)/2;
  let h = 0;
  if (d !== 0) { if (max===r) h=((g-b)/d)%6; else if (max===g) h=(b-r)/d+2; else h=(r-g)/d+4; h*=60; if (h<0) h+=360; }
  h = (h+180)%360; // complementario
  const s = 0.7, c = (1-Math.abs(2*0.5-1))*s, x = c*(1-Math.abs(((h/60)%2)-1)), mm = 0.5 - c/2;
  let rr=0,gg=0,bb=0;
  if (h<60){rr=c;gg=x;} else if (h<120){rr=x;gg=c;} else if (h<180){gg=c;bb=x;}
  else if (h<240){gg=x;bb=c;} else if (h<300){rr=x;bb=c;} else {rr=c;bb=x;}
  const to = (v:number)=>Math.round((v+mm)*255).toString(16).padStart(2,"0");
  return `#${to(rr)}${to(gg)}${to(bb)}`;
}

export default function GridView({ department, employees, allEmployees, weekOverrides, schedule, onSchedule, scheduleEdits, onScheduleEditsChange, showToast, generateRef, weekMonday, storeBilling, storeEvents, onSaveStoreEvents, eventCatalog, storeClosed, onSaveStoreClosed }: Props) {
  const [mode, setMode] = useState<"dia"|"semana">("dia");
  const [dayIdx, setDayIdx] = useState(0);
  const [loading, setLoading] = useState(false);
  const [selectedEmp, setSelectedEmp] = useState<string>("");
  const [events, setEvents] = useState<Record<string, WeekEvent>>({});
  const [eventModal, setEventModal] = useState<{day:DayKey;event:WeekEvent}|null>(null);
  const [compact, setCompact] = useState(false);
  const [stadium, setStadium] = useState<Record<string, Record<string, boolean>>>({});

  const params = department.params;
  const color = department.color;

  const weekDocId = `${department.id}_${weekIsoId(weekMonday)}`;

  // Load week events
  useEffect(() => {
    getDoc(doc(db,"weeks",weekDocId)).then(s => { if(s.exists()) setEvents(s.data().events??{}); else setEvents({}); });
  }, [weekDocId]);
  useEffect(() => {
    getDoc(doc(db,"stadiumShifts",weekDocId)).then(s => setStadium(s.exists() ? (s.data().shifts ?? {}) : {}));
  }, [weekDocId]);

  const mergedStoreHours = useMemo(() => {
    const m: Record<string,StoreHours> = {};
    for (const d of DAYS_KEYS) {
      m[d] = { ...params.store_hours[d] };
      const stId = storeEvents[d];
      const catEv = stId ? eventCatalog.find((e) => e.id === stId) : null;
      if (catEv) {
        delete m[d].extra;
        m[d].special = catEv.id;
        if (catEv.close) m[d].close = catEv.close;
      } else {
        const ev = events[d];
        if (ev?.type === "match") { m[d].special = "match"; if (ev.close) m[d].close = ev.close; }
        else if (ev?.type === "inventory") { m[d].special = "inventory"; if (ev.extra) m[d].extra = ev.extra; }
        else { delete m[d].special; delete m[d].extra; }
      }
    }
    return m;
  }, [params.store_hours, events, storeEvents, eventCatalog]);

  // Horario EFECTIVO = generado fusionado con ediciones manuales persistidas.
  // Cobertura recalculada solo en los días editados (el resto la conserva del solver).
  const displaySchedule = useMemo(() => {
    const merged = mergeSchedule(schedule, scheduleEdits);
    const withAbs = applyAbsences(merged, allEmployees);
    if (!withAbs) return null;
    const stadiumDays = DAYS_KEYS.filter(d => Object.values(stadium).some(m => m?.[d]));
    const days = new Set<DayKey>([...editedDays(scheduleEdits), ...absenceDays(allEmployees), ...stadiumDays]);
    if (days.size === 0) return withAbs;
    const coverage = { ...withAbs.coverage };
    for (const d of days) coverage[d] = recalcCoverage(d, withAbs, employees, params, mergedStoreHours, storeBilling, stadium);
    return { ...withAbs, coverage };
  }, [schedule, scheduleEdits, allEmployees, employees, params, mergedStoreHours, storeBilling, stadium]);

  async function saveEvents(ne: Record<string,WeekEvent>) { setEvents(ne); await setDoc(doc(db,"weeks",weekDocId),{events:ne},{merge:true}); }
  function addEvent(day:DayKey,ev:WeekEvent) { saveEvents({...events,[day]:ev}); setEventModal(null); showToast(`Evento añadido al ${DAY_LABELS[day]}`); }
  function removeEvent(day:DayKey) { const n={...events}; delete n[day]; saveEvents(n); setEventModal(null); }

  const handleGenerate = useCallback(async () => {
    if (hasEdits(scheduleEdits) && !confirm("Se descartarán los ajustes manuales. ¿Continuar?")) return;
    setLoading(true);
    try {
      const closedDays = DAYS_KEYS.filter(d => storeClosed[d]);
      const solverEmps = employees.map(emp => {
        const abs = [...(emp.absences??[]).filter(a=>Array.isArray(a.days)&&a.days.length>0)];
        if (closedDays.length>0) abs.push({ type:"FES", days:[...closedDays] });
        return { id:emp.id, name:emp.name, weekly_hours:emp.weekly_hours, availability:emp.availability,
          ...(emp.fixed?{fixed:emp.fixed}:{}), ...(abs.length>0?{absences:abs}:{}) };
      });
      // Build solver params based on demand mode
      const mode2 = params.demand_mode ?? "billing";
      const genStoreHours: Record<string, StoreHours> = { ...mergedStoreHours };
      for (const d of closedDays) genStoreHours[d] = { open: "00:00", close: "00:00" };
      const solverParams: Record<string, unknown> = { ...params, store_hours: genStoreHours };

      if (mode2 === "billing") {
        // Apply billing_pct to store billing → dept billing
        const pct = (params.billing_pct ?? 100) / 100;
        const deptDaily: Record<string, number> = {};
        for (const d of DAYS_KEYS) deptDaily[d] = Math.round((storeBilling[d] ?? 0) * pct);
        solverParams.billing = { ...params.billing, daily: deptDaily };
      } else if (mode2 === "cajas") {
        // Cajas: compute demand_curve from billing × profile / ticket / clients_per_cash
        const ticket = params.ticket_medio ?? 25;
        const cpcH = params.clients_per_cash_hour ?? 15;
        const curve: Record<string, { from: string; to: string; min: number; max: number }[]> = {};
        for (const d of DAYS_KEYS) {
          const sh2 = mergedStoreHours[d];
          if (!sh2) continue;
          const dayBill = storeBilling[d] ?? 0;
          const profName = sh2.special && sh2.special !== "inventory" ? sh2.special : "normal";
          const prof = params.billing?.profiles?.[profName] ?? params.billing?.profiles?.normal ?? {};
          const bands: { from: string; to: string; min: number; max: number }[] = [];
          for (const [hrS, pct] of Object.entries(prof).sort(([a],[b]) => +a - +b)) {
            const hr = +hrS;
            if (!pct) continue;
            const clientsPerHour = dayBill * (pct as number) / 100 / ticket;
            const cajas = Math.max(1, Math.ceil(clientsPerHour / cpcH));
            bands.push({ from: `${String(hr).padStart(2,"0")}:00`, to: `${String(hr+1).padStart(2,"0")}:00`, min: cajas, max: cajas + 1 });
          }
          curve[d] = bands;
        }
        solverParams.demand_curve = curve;
        solverParams.billing = { ...params.billing, daily: Object.fromEntries(DAYS_KEYS.map(d => [d, 0])) };
      } else if (mode2 === "cobertura") {
        // Coverage mode: send demand_curve, zero out billing
        const curve: Record<string, { from: string; to: string; min: number; max: number }[]> = {};
        const bands = params.coverage_bands ?? [];
        for (const d of DAYS_KEYS) curve[d] = bands;
        solverParams.demand_curve = curve;
        solverParams.billing = { ...params.billing, daily: Object.fromEntries(DAYS_KEYS.map(d => [d, 0])) };
      }

      const payload = { department:{id:department.id,name:department.name}, params:solverParams, employees:solverEmps };
      const res = await fetch(`${SOLVER_URL}/api/solve`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
      if(!res.ok) throw new Error(`HTTP ${res.status}`);
      const result: SolveResult = await res.json();
      onSchedule(result);
      // Regenerar descarta las ediciones manuales (generado + ediciones se reinician juntos)
      onScheduleEditsChange({});
      await deleteDoc(doc(db,"scheduleEdits",weekDocId));
      await setDoc(doc(db,"schedules",weekDocId),{ weekStart:weekMonday, weekIso:weekIsoId(weekMonday), department:department.id, ...result });
      // Recordar (por dispositivo) el último cuadrante generado para reabrir aquí.
      try { localStorage.setItem("last_generated", JSON.stringify({ deptId: department.id, weekMonday })); } catch {}
      showToast(`<b>${result.status}</b> · Objetivo ${result.objective}${result.warnings.length>0?` · ${result.warnings.length} avisos`:""}`);
    } catch(e) { showToast(`Error: ${e instanceof Error?e.message:"desconocido"}`); }
    finally { setLoading(false); }
  }, [department,employees,params,mergedStoreHours,weekDocId,weekMonday,onSchedule,showToast,scheduleEdits,onScheduleEditsChange,storeBilling,storeClosed]);

  useEffect(() => { generateRef.current=handleGenerate; return()=>{generateRef.current=null;}; }, [handleGenerate,generateRef]);

  function handleManualEdit(empId:string,day:DayKey,newStart:string,newHours:number) {
    const entry:ScheduleEntry = {start:newStart,end:hh(tm(newStart)+newHours*60),hours:newHours,code:"normal"};
    const next:ScheduleEdits = { ...scheduleEdits, [empId]: { ...(scheduleEdits[empId] ?? {}), [day]: entry } };
    // Optimista: aplica el estado y repinta SIEMPRE (el EFECTIVO se re-deriva y weekComplSplit recalcula),
    // aunque la escritura a Firestore falle.
    onScheduleEditsChange(next);
    // Persiste después. Si Firestore deniega/falla, se ve en consola y se avisa; la edición en sesión se mantiene.
    setDoc(doc(db,"scheduleEdits",weekDocId), next).catch((err) => {
      console.error("[scheduleEdits] no se pudo persistir la edición manual:", err);
      showToast("⚠ No se pudo guardar la edición (revisa la conexión)");
    });
  }

  function toggleStadium(empId:string, day:DayKey) {
    const empMap = { ...(stadium[empId] ?? {}) };
    if (empMap[day]) delete empMap[day]; else empMap[day] = true;
    const next = { ...stadium, [empId]: empMap };
    if (Object.keys(empMap).length === 0) delete next[empId];
    setStadium(next);
    setDoc(doc(db,"stadiumShifts",weekDocId), { shifts: next }).catch(err => console.error("[stadium]", err));
  }

  function handleSetDayOff(empId:string,day:DayKey) {
    const next:ScheduleEdits = { ...scheduleEdits, [empId]: { ...(scheduleEdits[empId] ?? {}), [day]: { code:"off" } } };
    // Mismo patrón optimista que handleManualEdit: actualiza estado y repinta SIEMPRE; luego persiste.
    onScheduleEditsChange(next);
    setDoc(doc(db,"scheduleEdits",weekDocId), next).catch((err) => {
      console.error("[scheduleEdits] poner libre:", err);
      showToast("⚠ No se pudo guardar el cambio (revisa la conexión)");
    });
  }

  // Inactive employees for display
  const inactiveIds = new Set(Object.entries(weekOverrides).filter(([,v])=>v.active===false).map(([k])=>k));

  return (
    <>
      <div className="gridbar">
        <div className="gridtoggle">
          <button className={`gt ${mode==="dia"?"active":""}`} onClick={()=>setMode("dia")}>Por día</button>
          <button className={`gt ${mode==="semana"?"active":""}`} onClick={()=>setMode("semana")}>Semana completa</button>
        </div>
        {!selectedEmp && mode==="semana" && displaySchedule && (
          <button
            className="btn btn-ghost"
            onClick={()=>setCompact(c=>!c)}
            title={compact ? "Mostrar todos los empleados" : "Mostrar solo quien trabaja cada día"}
            style={compact ? { background:"var(--garnet)", color:"#fff" } : undefined}
          >
            <svg className="ico" viewBox="0 0 24 24" style={{width:14,height:14}}>
              {compact
                ? (<><path d="M7 9l5-5 5 5"/><path d="M7 15l5 5 5-5"/></>)
                : (<><path d="M7 4l5 5 5-5"/><path d="M7 20l5-5 5 5"/></>)}
            </svg>
            {compact ? "Ver todos" : "Compactar"}
          </button>
        )}
        {/* Worker selector — inline in toolbar */}
        <div style={{display:"flex",alignItems:"center",gap:6}}>
          <select className="sel" value={selectedEmp} onChange={e=>setSelectedEmp(e.target.value)} style={{minWidth:130,fontSize:12}}>
            <option value="">Todos</option>
            {employees.map(emp=><option key={emp.id} value={emp.id}>{emp.name}</option>)}
          </select>
          {selectedEmp && displaySchedule && (
            <button className="btn btn-ghost" style={{padding:"5px 8px",fontSize:10}} onClick={()=>{
              const text = buildFichaText(selectedEmp, employees, displaySchedule, department, weekMonday, params, scheduleEdits);
              navigator.clipboard.writeText(text).then(()=>showToast("Copiado ✓"));
            }}>
              <svg className="ico" viewBox="0 0 24 24" style={{width:12,height:12}}><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
          )}
        </div>
        <div className="spacer"/>
        {loading && <span className="spinner" style={{borderColor:"var(--garnet)",borderTopColor:"#fff"}}/>}
        {displaySchedule && (
          <button className="btn btn-ghost" onClick={() => printA3(department, employees, displaySchedule, mergedStoreHours, weekLabel(weekMonday), scheduleEdits)}>
            <svg className="ico" viewBox="0 0 24 24"><path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-2M6 14h12v7H6Z"/></svg> Cuadrante A3
          </button>
        )}
      </div>

      {/* Ficha individual */}
      {selectedEmp && (<FichaView empId={selectedEmp} employees={employees} schedule={displaySchedule} department={department} weekMonday={weekMonday} params={params} scheduleEdits={scheduleEdits} />)}

      {!selectedEmp && mode==="dia" && (<>
        <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:14,flexWrap:"wrap"}}>
          <div className="days" style={{marginBottom:0}}>
            {DAYS_KEYS.map((d,i)=>(
              <div key={d} className={`day ${i===dayIdx?"active":""}`} onClick={()=>setDayIdx(i)}>
                {DAY_SHORT[d]}
                {events[d]?.type==="match"&&<span className="matchbadge">Partido</span>}
                {storeEvents[d] && <span className="matchbadge">{eventCatalog.find((e) => e.id === storeEvents[d])?.code ?? "P"}</span>}
                {events[d]?.type==="inventory"&&<span className="matchbadge" style={{background:"#e7e0fb",color:"#5b32b0"}}>Invent.</span>}
                {storeClosed[d] && <span className="matchbadge" style={{background:"#ffe0e0",color:"#b00020"}}>Cerrado</span>}
                <button onClick={e=>{e.stopPropagation();setEventModal({day:d,event:events[d]??{type:"inventory"}});}} style={{background:"none",border:"none",cursor:"pointer",fontSize:10,color:"var(--ink-3)",marginLeft:2,padding:0}}>⚙</button>
              </div>
            ))}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ fontSize: 12, color: "var(--ink-3)" }}>Partido:</span>
            <select className="sel" value={storeEvents[DAYS_KEYS[dayIdx]] ?? ""} onChange={(e) => {
              const se = { ...storeEvents };
              if (e.target.value) se[DAYS_KEYS[dayIdx]] = e.target.value; else delete se[DAYS_KEYS[dayIdx]];
              onSaveStoreEvents(se);
            }}>
              <option value="">— Ninguno</option>
              {eventCatalog.map((ev) => <option key={ev.id} value={ev.id}>{ev.code} · {ev.label}</option>)}
            </select>
          </div>
          <label style={{ display:"flex", alignItems:"center", gap:4, fontSize:12, color:"var(--ink-3)", cursor:"pointer" }}>
            <input type="checkbox" checked={!!storeClosed[DAYS_KEYS[dayIdx]]} onChange={(e)=>{
              const sc = { ...storeClosed };
              if (e.target.checked) sc[DAYS_KEYS[dayIdx]] = true; else delete sc[DAYS_KEYS[dayIdx]];
              onSaveStoreClosed(sc);
            }} />
            Tienda cerrada (festivo)
          </label>
          <div style={{marginLeft:"auto",display:"flex",flexWrap:"wrap",gap:8,alignItems:"center",opacity:.7,fontSize:10}}>
            <span><span className="lgsw" style={{background:color,display:"inline-block",width:12,height:9,borderRadius:3,verticalAlign:"middle",marginRight:3}}/> Norm.</span>
            <span><span style={{background:"#d4940a",display:"inline-block",width:12,height:9,borderRadius:3,verticalAlign:"middle",marginRight:3}}/> Compl.</span>
            <span><span className="lgsw lg-vac" style={{display:"inline-block",width:12,height:9,borderRadius:3,verticalAlign:"middle",marginRight:3}}/> Aus.</span>
            <span style={{color:"var(--ink-3)"}}><b>DLB</b> libre · <b>VCN</b> vac · <b>FRC</b> fest · <b>DEC</b> conv · <b>BJA</b> baja</span>
          </div>
        </div>
        <div className="card">
          <div className="chead">
            <h3>Cuadrante · {DAY_LABELS[DAYS_KEYS[dayIdx]]}{events[DAYS_KEYS[dayIdx]]?.type==="match"?" · Partido":events[DAYS_KEYS[dayIdx]]?.type==="inventory"?" · Inventario":""}</h3>
            <span className="sub">desde apertura − montaje</span>
          </div>
          {displaySchedule ? (
            <div className="gwrap"><DayGrid day={DAYS_KEYS[dayIdx]} params={params} storeHours={mergedStoreHours} storeBilling={storeBilling} employees={employees} allEmployees={allEmployees} inactiveIds={inactiveIds} weekOverrides={weekOverrides} schedule={displaySchedule} scheduleEdits={scheduleEdits} color={color} compact={false} onManualEdit={handleManualEdit} onSetOff={handleSetDayOff} stadium={stadium} onToggleStadium={toggleStadium}/></div>
          ) : (
            <div className="cardpad" style={{textAlign:"center",color:"var(--ink-3)",padding:40}}>Pulsa <b>Generar</b> para calcular el cuadrante</div>
          )}
        </div>
      </>)}

      {!selectedEmp && mode==="semana" && (<div>
        {displaySchedule ? DAYS_KEYS.map(d=>(
          <div key={d} className="dayblock">
            <h5>{DAY_LABELS[d]} {events[d]?.type==="match"&&<span className="dbtag match">Partido</span>}{events[d]?.type==="inventory"&&<span className="dbtag inv">Inventario</span>}</h5>
            <div className="gscroll"><DayGrid day={d} params={params} storeHours={mergedStoreHours} storeBilling={storeBilling} employees={employees} allEmployees={allEmployees} inactiveIds={inactiveIds} weekOverrides={weekOverrides} schedule={displaySchedule} scheduleEdits={scheduleEdits} color={color} compact={compact} onManualEdit={handleManualEdit} onSetOff={handleSetDayOff} stadium={stadium} onToggleStadium={toggleStadium}/></div>
          </div>
        )) : <div className="card cardpad" style={{textAlign:"center",color:"var(--ink-3)",padding:40}}>Pulsa <b>Generar</b></div>}
      </div>)}

      {/* Weekly complementary summary — cómputo SEMANAL vs contrato */}
      {displaySchedule && (() => {
        let totalCompl = 0;
        const avisos: string[] = [];
        for (const emp of employees) {
          const s = weekComplSplit(displaySchedule.schedule?.[emp.id], emp.weekly_hours, contractDist(emp.weekly_hours, params).hpd, editedDaysOf(scheduleEdits, emp.id));
          totalCompl += s.compl;
          if (!s.worked) continue;
          if (s.compl > 0) avisos.push(`${emp.name}: ${s.compl}h complementarias`);
          else if (s.missing > 0) avisos.push(`${emp.name}: faltan ${s.missing}h`);
        }
        return (totalCompl > 0 || avisos.length > 0) ? (
          <div style={{ marginTop: 10, padding: "8px 14px", background: "#fdf4dd", border: "1px solid #e8c96a", borderRadius: 10, fontSize: 13, fontWeight: 600, color: "#8a5e00" }}>
            Complementarias semana ({department.name}): {totalCompl}h
            {avisos.map((a, i) => <div key={i} style={{ fontSize: 11, fontWeight: 500, marginTop: 2 }}>{a}</div>)}
          </div>
        ) : null;
      })()}

      {/* Cuadrícula-resumen semanal: matriz persona × L-D (solo con cuadrante generado) */}
      {!selectedEmp && displaySchedule && (() => {
        const mono = "'Spline Sans Mono'";
        const rows = employees.map(emp => ({
          emp,
          split: weekComplSplit(displaySchedule.schedule?.[emp.id], emp.weekly_hours, contractDist(emp.weekly_hours, params).hpd),
        }));
        const dayTotals = DAYS_KEYS.map(d => rows.reduce((s, r) =>
          displaySchedule.schedule?.[r.emp.id]?.[d]?.code === "normal" ? s + r.split.days[d].hours : s, 0));
        const dayPeople = DAYS_KEYS.map(d => rows.reduce((n, r) =>
          displaySchedule.schedule?.[r.emp.id]?.[d]?.code === "normal" ? n + 1 : n, 0));
        const grandTotal = rows.reduce((s, r) => s + r.split.total, 0);

        const th: React.CSSProperties = { padding: "6px 8px", fontSize: 11, fontWeight: 700, color: "var(--ink-3)", textAlign: "center" };
        const dcell: React.CSSProperties = { padding: "5px 6px", textAlign: "center" };
        const pill: React.CSSProperties = { padding: "2px 8px", borderRadius: 10, fontSize: 11, fontWeight: 700 };

        return (
          <div className="card" style={{ marginTop: 14 }}>
            <div className="chead"><h3>Resumen semanal</h3></div>
            <div style={{ overflowX: "auto", maxHeight: 420, overflowY: "auto" }}>
              <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 12 }}>
                <thead>
                  <tr>
                    <th style={{ ...th, textAlign: "left", paddingLeft: 14 }}>Nombre</th>
                    <th style={th}>Base</th>
                    <th style={th}>Check</th>
                    {DAYS_KEYS.map(d => <th key={d} style={{ ...th, background: "#e7f5ef", color: "#0f6e56" }}>{DAY_SHORT[d]}</th>)}
                    <th style={th}>Tot</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ emp, split }) => (
                    <tr key={emp.id} style={{ borderTop: "1px solid var(--line-2)" }}>
                      <td style={{ padding: "5px 8px 5px 14px", fontWeight: 600, whiteSpace: "nowrap" }}>{emp.name}</td>
                      <td style={{ ...dcell, fontFamily: mono }}>{emp.weekly_hours}</td>
                      <td style={dcell}>
                        {split.missing === 0
                          ? <span style={{ ...pill, background: "#d8f1e7", color: "#0f6e56" }}>ok</span>
                          : <span style={{ ...pill, background: "#fbe1e8", color: "var(--garnet)" }}>✕</span>}
                      </td>
                      {DAYS_KEYS.map(d => {
                        const code = displaySchedule.schedule?.[emp.id]?.[d]?.code;
                        let content: string;
                        let st: React.CSSProperties = { ...dcell, fontFamily: mono };
                        if (code === "normal") { content = String(split.days[d].hours); st = { ...st, background: "#e7f5ef", color: "#0f6e56" }; }
                        else if (code && code !== "off") { content = code.toUpperCase().slice(0, 3); st = { ...st, background: "#f0f0f0", color: "var(--ink-2)" }; }
                        else { content = "DLB"; st = { ...st, background: "#f0f0f0", color: "var(--ink-2)" }; }
                        return <td key={d} style={st}>{content}</td>;
                      })}
                      <td style={{ ...dcell, fontFamily: mono, fontWeight: 700, ...(split.compl > 0 ? { color: "#b87800" } : {}) }}
                        title={split.compl > 0 ? `incluye ${split.compl}h complementarias` : undefined}>{split.total}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr style={{ borderTop: "2px solid var(--line)" }}>
                    <td style={{ padding: "6px 8px 6px 14px", fontWeight: 700 }}>Total</td>
                    <td style={dcell} /><td style={dcell} />
                    {dayTotals.map((t, i) => <td key={i} style={{ ...dcell, fontFamily: mono, fontWeight: 700 }}>{t}</td>)}
                    <td style={{ ...dcell, fontFamily: mono, fontWeight: 700 }}>{grandTotal}</td>
                  </tr>
                  <tr>
                    <td style={{ padding: "4px 8px 8px 14px", fontWeight: 600, color: "var(--ink-3)", fontSize: 11 }}>Personas</td>
                    <td style={dcell} /><td style={dcell} />
                    {dayPeople.map((p, i) => <td key={i} style={{ ...dcell, fontFamily: mono, color: "var(--ink-2)" }}>{p}</td>)}
                    <td style={dcell} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        );
      })()}

      {displaySchedule && displaySchedule.warnings.length>0 && (
        <div style={{marginTop:14,background:"#fdf0d6",border:"1px solid var(--gold-deep)",borderRadius:12,padding:"12px 16px"}}>
          <b style={{color:"var(--gold-deep)"}}>Avisos ({displaySchedule.warnings.length})</b>
          {displaySchedule.warnings.map((w,i)=><p key={i} style={{fontSize:12,color:"var(--ink-2)",marginTop:4}}>{w}</p>)}
        </div>
      )}

      {eventModal && <EventModal event={eventModal.event} day={eventModal.day} onSave={ev=>addEvent(eventModal.day,ev)} onRemove={()=>removeEvent(eventModal.day)} onClose={()=>setEventModal(null)} hasEvent={!!events[eventModal.day]}/>}
    </>
  );
}

/* Event Modal (unchanged) */
function EventModal({event,day,onSave,onRemove,onClose,hasEvent}:{event:WeekEvent;day:DayKey;onSave:(e:WeekEvent)=>void;onRemove:()=>void;onClose:()=>void;hasEvent:boolean}) {
  const [ev,setEv]=useState<WeekEvent>(event);
  return <div className="modal-overlay" onClick={onClose}><div className="modal" onClick={e=>e.stopPropagation()} style={{width:400}}>
    <div className="modal-head"><h3>Evento — {DAY_LABELS[day]}</h3><button className="editbtn" onClick={onClose} style={{background:"transparent"}}>✕</button></div>
    <div className="modal-body">
      <div className="form-field"><label>Tipo</label><div style={{display:"flex",gap:8}}>
        <button className={`prof ${ev.type==="inventory"?"active":""}`} onClick={()=>setEv({...ev,type:"inventory"})}>Inventario 📦</button>
      </div></div>
      {ev.type==="inventory"&&<><div style={{display:"flex",gap:10}}><div className="form-field" style={{flex:1}}><label>Desde</label><input className="timeinput" value={ev.extra?.from??"21:00"} onChange={e=>setEv({...ev,extra:{...(ev.extra??{from:"21:00",to:"01:00",min:2,max:3}),from:e.target.value}})}/></div><div className="form-field" style={{flex:1}}><label>Hasta</label><input className="timeinput" value={ev.extra?.to??"01:00"} onChange={e=>setEv({...ev,extra:{...(ev.extra??{from:"21:00",to:"01:00",min:2,max:3}),to:e.target.value}})}/></div></div><div style={{display:"flex",gap:10}}><div className="form-field" style={{flex:1}}><label>Mín</label><input className="num" type="number" value={ev.extra?.min??2} onChange={e=>setEv({...ev,extra:{...(ev.extra??{from:"21:00",to:"01:00",min:2,max:3}),min:+e.target.value}})}/></div><div className="form-field" style={{flex:1}}><label>Máx</label><input className="num" type="number" value={ev.extra?.max??3} onChange={e=>setEv({...ev,extra:{...(ev.extra??{from:"21:00",to:"01:00",min:2,max:3}),max:+e.target.value}})}/></div></div></>}
    </div>
    <div className="modal-foot">{hasEvent&&<button className="btn-danger" onClick={onRemove}>Quitar evento</button>}<div className="spacer"/><button className="btn btn-ghost" onClick={onClose}>Cancelar</button><button className="btn btn-go" onClick={()=>onSave(ev)}>Guardar</button></div>
  </div></div>;
}

/* ÚNICO cálculo del aconsejado por franja abierta, consciente de demand_mode y billing_pct.
   Se usa tanto al recalcular cobertura al editar como al pintar la fila ACONSEJADO. */
function computeTargetMap(day:DayKey,params:Department["params"],sh:StoreHours,storeDaily:Record<string,number>):Record<string,number> {
  const out:Record<string,number>={};
  const openM=tm(sh.open); const cr=tm(sh.close); const closeM=cr<=openM?cr+1440:cr;
  const mode=params.demand_mode??"billing";
  const billing=params.billing;
  const prof=billing?.profiles?.[sh.special==="match"?"match":"normal"]??{};
  if(mode==="cobertura"){
    const bands=params.coverage_bands??[];
    for(let m=openM;m<closeM;m+=30){
      const x=m%1440; let tgt=0;
      for(const b of bands){
        const F=tm(b.from); const Traw=tm(b.to); const T=Traw<=F?Traw+1440:Traw;
        if((x>=F&&x<T)||(x+1440>=F&&x+1440<T)){tgt=b.min;break;}
      }
      out[hh(m)]=tgt;
    }
  }else if(mode==="cajas"){
    const store=storeDaily?.[day]??0; const ticket=params.ticket_medio??25; const cpc=params.clients_per_cash_hour??15;
    for(let m=openM;m<closeM;m+=30){const hr=Math.floor(m/60)%24;const p=prof[String(hr)]??0;out[hh(m)]=(p>0&&store>0&&ticket>0)?Math.max(1,Math.ceil(store*p/100/ticket/cpc)):0;}
  }else{ // billing
    const prod=billing?.productivity_eur_per_person_hour??420;
    const deptBill=(storeDaily?.[day]??0)*(params.billing_pct??100)/100;
    for(let m=openM;m<closeM;m+=30){const hr=Math.floor(m/60)%24;const p=prof[String(hr)]??0;out[hh(m)]=(p>0&&deptBill>0)?Math.max(1,Math.round(deptBill*p/100/prod)):1;}
  }
  return out;
}

/* Coverage recalc — assigned igual que antes; target via computeTargetMap (único cálculo). */
function recalcCoverage(day:DayKey,sched:SolveResult,employees:Employee[],params:Department["params"],storeHours:Record<string,StoreHours>,storeDaily:Record<string,number>,stadium:Record<string,Record<string,boolean>>):CoverageSlot[] {
  const sh=storeHours[day]; if(!sh) return [];
  const openM=tm(sh.open); const cr=tm(sh.close); const closeM=cr<=openM?cr+1440:cr;
  const preM=openM-(params.preopen?.minutes??30); const postM=closeM+(params.postclose?.minutes??30);
  let endM=postM; if(sh.extra){const et=tm(sh.extra.to);endM=Math.max(endM,et<=openM?et+1440:et);}
  const t0=preM; const n=Math.ceil((endM-t0)/30); const cov=new Array(n).fill(0);
  for(const emp of employees){if(stadium[emp.id]?.[day])continue;const e=sched.schedule?.[emp.id]?.[day];if(!e||e.code!=="normal"||!e.start)continue;const s=tm(e.start);const sl=(e.hours??0)*2;for(let i=0;i<sl;i++){const idx=Math.round((s+i*30-t0)/30);if(idx>=0&&idx<n)cov[idx]++;}}
  const tmap=computeTargetMap(day,params,sh,storeDaily);
  return cov.map((a,k)=>{const m=t0+k*30;const open=m>=openM&&m<closeM;return{time:hh(m),target:open?(tmap[hh(m)]??0):0,assigned:a};});
}

/* DayGrid — with COMPL column, overrides indicators */
function DayGrid({day,params,storeHours,storeBilling,employees,allEmployees,inactiveIds,weekOverrides,schedule,scheduleEdits,color,compact,onManualEdit,onSetOff,stadium,onToggleStadium}:{
  day:DayKey;params:Department["params"];storeHours:Record<string,StoreHours>;storeBilling:Record<string,number>;
  employees:Employee[];allEmployees:Employee[];inactiveIds:Set<string>;weekOverrides:Record<string,WeekOverride>;
  schedule:SolveResult;scheduleEdits:ScheduleEdits;color:string;compact:boolean;
  onManualEdit:(empId:string,day:DayKey,start:string,hours:number)=>void;
  onSetOff:(empId:string,day:DayKey)=>void;
  stadium:Record<string,Record<string,boolean>>;
  onToggleStadium:(empId:string,day:DayKey)=>void;
}) {
  const sh=storeHours[day]; if(!sh) return null;
  const openM=tm(sh.open);const cr=tm(sh.close);const closeM=cr<=openM?cr+1440:cr;
  const preM=openM-(params.preopen?.minutes??30);const postM=closeM+(params.postclose?.minutes??30);
  let endM=postM;if(sh.extra){const et=tm(sh.extra.to);endM=Math.max(endM,et<=openM?et+1440:et);}
  const t0=preM;const slotCount=Math.ceil((endM-t0)/30);
  const stadColor = stadiumColor(color);
  const isOpen=(m:number)=>m>=openM&&m<closeM;
  const isBand=(m:number)=>m<openM||m>=closeM;
  const covMap:Record<string,CoverageSlot>={};(schedule.coverage?.[day]??[]).forEach(c=>{covMap[c.time]=c;});

  // ACONSEJADO: ÚNICO cálculo (mismo que recalcCoverage), consciente del modo y del % del dpto.
  const targetMap=computeTargetMap(day,params,sh,storeBilling);
  const dragRef=useRef<{empId:string;mode:"move"|"start"|"end";origStart:number;origSlots:number;startX:number}|null>(null);
  const [dragPreview,setDragPreview]=useState<{empId:string;startSlot:number;slots:number}|null>(null);
  function onPD(e:React.PointerEvent,empId:string,ss:number,sl:number,ck:number){e.preventDefault();dragRef.current={empId,origStart:ss,origSlots:sl,mode:ck===ss?"start":ck===ss+sl-1?"end":"move",startX:e.clientX};setDragPreview({empId,startSlot:ss,slots:sl});(e.target as HTMLElement).setPointerCapture(e.pointerId);}
  function onPM(e:React.PointerEvent){if(!dragRef.current)return;const dr=dragRef.current;const dx=Math.round((e.clientX-dr.startX)/24);if(dr.mode==="move")setDragPreview({empId:dr.empId,startSlot:Math.max(0,Math.min(slotCount-dr.origSlots,dr.origStart+dx)),slots:dr.origSlots});else if(dr.mode==="end")setDragPreview({empId:dr.empId,startSlot:dr.origStart,slots:Math.max(1,dr.origSlots+dx)});else setDragPreview({empId:dr.empId,startSlot:Math.max(0,dr.origStart+dx),slots:Math.max(1,dr.origSlots-dx)});}
  function onPU(){if(!dragRef.current||!dragPreview){dragRef.current=null;setDragPreview(null);return;}onManualEdit(dragRef.current.empId,day,hh(t0+dragPreview.startSlot*30),dragPreview.slots/2);dragRef.current=null;setDragPreview(null);}

  // Añadir turno en un día libre: empieza en la APERTURA; horas = jornada estándar (múltiplos de 0,5h),
  // recortado si no cabe antes del final del grid. La fila se vuelve "working" sola y ya se arrastra.
  function addShiftFromOpen(emp:Employee){
    const want=Math.max(1,Math.round((contractDist(emp.weekly_hours, params).hpd)*2)); // slots de 30 min
    const dur=Math.min(want,Math.max(1,Math.round((endM-openM)/30)));
    onManualEdit(emp.id,day,hh(openM),dur/2);
  }

  // Ocultar INACTIVOS del cuadrante (siguen visibles en Equipo para reactivarlos).
  const visibleEmployees = allEmployees.filter((emp) => !inactiveIds.has(emp.id));
  const showEmployees = compact
    ? visibleEmployees.filter((emp) => {
        const inactive = inactiveIds.has(emp.id);
        const e = schedule.schedule?.[emp.id]?.[day];
        const isOff = inactive || !e || e.code === "off";
        const isVac = !inactive && !!e?.code && e.code !== "normal" && e.code !== "off";
        return !isOff && !isVac; // solo quien trabaja ese día
      })
    : visibleEmployees;

  return (
    <div onPointerMove={onPM} onPointerUp={onPU}>
      {/* HEADER */}
      <div className="ghead"><div className="grow">
        <div className="gmeta"><div className="c-obs"/><div className="c-name" style={{fontWeight:700}}>Empleado</div><div className="c-base">Base</div><div className="c-ent">Entrada</div><div className="c-tot">Total</div><div className="c-compl">C</div></div>
        <div className="cells">{Array.from({length:slotCount},(_,k)=>{const m=t0+k*30;if(m%60!==0)return null;const band=isBand(m);return <div key={k} className={`hourcell ${band?"bandhead":""}`}>{hh(m)}</div>;})}</div>
      </div></div>

      {/* EMPLOYEES */}
      {showEmployees.map(emp=>{
        const inactive = inactiveIds.has(emp.id);
        const hasOverride = !!weekOverrides[emp.id];
        const entry:ScheduleEntry|undefined = schedule.schedule?.[emp.id]?.[day];
        const isOff = inactive || !entry || entry.code==="off" || entry.code==="DLB";
        const isVac = !inactive && entry?.code && entry.code!=="normal" && entry.code!=="off" && entry.code!=="DLB";
        const isWorking = !isOff && !isVac;
        // Día LIBRE editable: activo, sin turno y SIN ausencia → se le puede añadir turno tocando la rejilla.
        const isFreeEditable = !inactive && (!entry || entry.code==="off" || entry.code==="DLB");
        const hpd = contractDist(emp.weekly_hours, params).hpd;
        // Weekly split: las horas editadas a mano se reparten al final → la parte normal disponible
        // al empezar ESTE día (rem) ya descuenta lo no editado; el exceso del día editado sale compl aquí.
        const dsplit = weekComplSplit(schedule.schedule?.[emp.id], emp.weekly_hours, hpd, editedDaysOf(scheduleEdits, emp.id)).days[day];
        const rem = dsplit.rem;
        const normRemSlots = Math.round(rem*2);
        const isStadium = !!stadium[emp.id]?.[day];

        let ssSlot=-1, shSlots=0;
        if(isWorking&&entry?.start){ssSlot=Math.round((tm(entry.start)-t0)/30);shSlots=(entry.hours??hpd)*2;}
        const dp=dragPreview?.empId===emp.id?dragPreview:null;
        const dS=dp?dp.startSlot:ssSlot;const dSl=dp?dp.slots:shSlots;

        // This day's complementary share of the WEEKLY excess (last hours of the week, in order)
        let dayHours = isWorking ? (entry?.hours ?? hpd) : 0;
        if(dp&&isWorking) dayHours = dp.slots/2;
        const dayRest = restHours(dayHours);
        const restSlots = Math.round(dayRest*2);
        const dayCompl = Math.max(0, dayHours - dayRest - rem);

        return (
          <div key={emp.id} className="grow" style={inactive?{opacity:.35}:{}}>
            <div className="gmeta">
              <div className="c-obs">{hasOverride&&<span style={{display:"inline-block",width:6,height:6,borderRadius:3,background:"#d4940a",marginLeft:4}}/>}</div>
              <div className="c-name">
                <div className="avmini" style={{background:inactive?"#bbb":color}}>{initials(emp.name)}</div>
                <div className="nm"><b>{emp.name}</b><span>{(() => { const av = emp.availability; const label = typeof av === "string" ? av : "⋯"; const cls = typeof av === "string" ? av : "F"; return <span className={`pill p-${cls}`}>{label}</span>; })()}{emp.fixed&&<svg className="lock" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>}</span></div>
              </div>
              <div className="c-base"><b>{emp.weekly_hours}</b>{weekOverrides[emp.id]?.weekly_hours!==undefined&&<span title="Base puntual de esta semana" style={{display:"inline-block",width:5,height:5,borderRadius:3,background:"#d4940a",marginLeft:3,verticalAlign:"middle"}}/>}</div>
              <div className="c-ent">{inactive?"INACT":isWorking?entry?.start:isVac?(entry?.code??"VCN").toUpperCase():isFreeEditable?(
                <button className="shiftadd" title="Añadir turno" onClick={()=>addShiftFromOpen(emp)}>
                  <svg viewBox="0 0 24 24" style={{width:12,height:12,stroke:"currentColor",strokeWidth:2.5,fill:"none",strokeLinecap:"round"}}><path d="M12 6v12M6 12h12"/></svg>
                </button>
              ):"DLB"}</div>
              <div className="c-tot"><b>{isWorking?entry?.hours:0}</b></div>
              <div className="c-compl" style={{color:dayCompl>0?"#b87800":"var(--ink-3)"}}><b style={{fontFamily:"'Spline Sans Mono'",fontSize:11}}>{dayCompl>0?`${dayCompl}h`:"0h"}</b></div>
            </div>
            <div className="cells">{Array.from({length:slotCount},(_,k)=>{
              const m=t0+k*30;const band=isBand(m);const he=(m+30)%60===0;
              if(isVac) return <div key={k} className={`cell w vac ${k===0?"s":""} ${k===slotCount-1?"e":""} ${he?"hourend":""}`} style={{"--dc":color} as React.CSSProperties}><div className="fill"/>{k===Math.floor(slotCount/2)&&<span className="entlabel dark">{(entry?.code??"AUS").toUpperCase().slice(0,3)}</span>}</div>;
              const inS=isWorking&&k>=dS&&k<dS+dSl;
              if(inS){const iS=k===dS,iE=k===dS+dSl-1;const off=k-dS;const isNorm=off<normRemSlots;const isRest=!isNorm&&off<normRemSlots+restSlots;const dc=isStadium?stadColor:isNorm?color:isRest?"#c9c9c9":"#d4940a";return <div key={k} className={`cell w ${iS?"s":""} ${iE?"e":""} ${he?"hourend":""} ${band?"band":""}`} style={{"--dc":dc,cursor:"grab"} as React.CSSProperties} onPointerDown={e=>onPD(e,emp.id,dS,dSl,k)}><div className="fill"/>{iS&&<span className="entlabel">{hh(t0+dS*30)}</span>}{iS&&<button className={`shiftstad${isStadium?" on":""}`} title="Horas en estadio (carpas del campo)" onPointerDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();e.preventDefault();onToggleStadium(emp.id,day);}}><svg viewBox="0 0 24 24" style={{width:11,height:11,stroke:"currentColor",strokeWidth:2,fill:"none"}}><ellipse cx="12" cy="12" rx="9" ry="5.5"/><ellipse cx="12" cy="12" rx="3.5" ry="2"/></svg></button>}{iE&&<button className="shiftdel" title="Poner Libre" onPointerDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();e.preventDefault();onSetOff(emp.id,day);}}><svg viewBox="0 0 24 24" style={{width:11,height:11,stroke:"currentColor",strokeWidth:3,fill:"none",strokeLinecap:"round"}}><path d="M6 12h12"/></svg></button>}</div>;}
              return <div key={k} className={`cell ${he?"hourend":""} ${band?"band":""}`}/>;
            })}</div>
          </div>
        );
      })}

      {/* ROW 1: PERSONAS (real) — with semaphore vs Aconsejado */}
      <div className="crow">
        <div className="gmeta"><div className="c-obs"/><div className="c-name" style={{fontSize:10}}>PERSONAS</div><div className="c-base"/><div className="c-ent"/><div className="c-tot"><b>{(() => { let t=0; for(const e of showEmployees){ const en=schedule.schedule?.[e.id]?.[day]; if(en?.code==="normal"&&en.hours) t+=en.hours; } return t; })()}h</b></div><div className="c-compl"><b>{(() => { let w=0; for(const e of showEmployees){ const en=schedule.schedule?.[e.id]?.[day]; if(en?.code==="normal") w++; } return w; })()}</b><small>trab.</small></div></div>
        <div className="cells">{Array.from({length:slotCount},(_,k)=>{
          const m=t0+k*30;const ts=hh(m);const cov=covMap[ts];const open=isOpen(m);const he=(m+30)%60===0;
          const a=cov?.assigned??0;
          const tgt=targetMap[ts]??0;
          let bg="transparent",col="var(--ink-3)";
          if(open&&tgt>0){if(a<tgt){bg="#fdecec";col="var(--bad)";}else if(a===tgt){bg="#e7f4ee";col="var(--ok)";}else{bg="#fdf0d6";col="var(--gold-deep)";}}
          else if(a>0){bg="#f5f7fa";}
          return <div key={k} className={`ccell ${he?"hourend":""}`} style={{background:bg,color:col}}>{a>0?a:""}</div>;
        })}</div>
      </div>
      {/* ROW 2: ACONSEJADO (live from current params) */}
      <div className="crow" style={{borderTop:"1px solid var(--line-2)",height:32,opacity:.7}}>
        <div className="gmeta"><div className="c-obs"/><div className="c-name" style={{fontSize:10,color:"var(--ink-3)"}}>ACONSEJADO</div><div className="c-base"/><div className="c-ent"/><div className="c-tot"/><div className="c-compl"/></div>
        <div className="cells">{Array.from({length:slotCount},(_,k)=>{
          const m=t0+k*30;const ts=hh(m);const open=isOpen(m);const he=(m+30)%60===0;
          const tgt=targetMap[ts]??0;
          return <div key={k} className={`ccell ${he?"hourend":""}`} style={{color:"var(--ink-3)",fontSize:10}}>{open&&tgt>0?tgt:""}</div>;
        })}</div>
      </div>
    </div>
  );
}

/* ── Worker Ficha ── */
const ABSENCE_LABELS: Record<string,string> = {
  VCN:"Vacaciones",VAA:"Vacaciones año anterior",FRC:"Festivo recuperado",
  DEC:"Día de convenio",BJA:"Baja",DLB:"Día libre",vacation:"Vacaciones",
};

function dayDate(weekMonday2: string, idx: number): string {
  const d = new Date(weekMonday2+"T00:00:00");
  d.setDate(d.getDate()+idx);
  return `${d.getDate()}/${d.getMonth()+1}`;
}

function fichaLine(entry: ScheduleEntry|undefined, normH: number, complH: number): string {
  if (!entry || entry.code === "off") return "Libre";
  if (entry.code === "normal" && entry.start && entry.end) {
    return complH > 0 ? `${entry.start} a ${entry.end} (${normH}h + ${complH}h compl.)` : `${entry.start} a ${entry.end} (${normH + complH}h)`;
  }
  return ABSENCE_LABELS[entry.code] ?? entry.code.toUpperCase();
}

function buildFichaText(empId: string, employees: Employee[], sched: SolveResult, dept: Department, weekMon: string, params: Department["params"], scheduleEdits: ScheduleEdits): string {
  const emp = employees.find(e=>e.id===empId);
  if (!emp) return "";
  const hpd = contractDist(emp.weekly_hours, params).hpd;
  const split = weekComplSplit(sched?.schedule?.[empId], emp.weekly_hours, hpd, editedDaysOf(scheduleEdits, empId));
  const lines = [`Horario · ${emp.name} · ${dept.name}`, weekLabel(weekMon), ""];
  DAYS_KEYS.forEach((d, i) => {
    const entry = sched?.schedule?.[empId]?.[d];
    const ds = split.days[d];
    lines.push(`${DAY_LABELS[d]} ${dayDate(weekMon,i)}: ${fichaLine(entry, ds.norm, ds.compl)}`);
  });
  lines.push("", `Total: ${split.total}h${split.compl > 0 ? ` (${split.norm}h + ${split.compl}h compl.)` : ""}`);
  return lines.join("\n");
}

function FichaView({empId,employees,schedule,department,weekMonday:wm,params,scheduleEdits}:{empId:string;employees:Employee[];schedule:SolveResult|null;department:Department;weekMonday:string;params:Department["params"];scheduleEdits:ScheduleEdits}) {
  const emp = employees.find(e=>e.id===empId);
  if (!emp) return null;
  if (!schedule) return <div className="card cardpad" style={{color:"var(--ink-3)",textAlign:"center",padding:30}}>Genera el cuadrante primero</div>;
  const hpd = contractDist(emp.weekly_hours, params).hpd;
  const split = weekComplSplit(schedule.schedule?.[empId], emp.weekly_hours, hpd, editedDaysOf(scheduleEdits, empId));
  return (
    <div className="card" style={{maxWidth:500}}>
      <div className="chead"><h3>{emp.name}</h3><span className="sub">{emp.weekly_hours}h/sem · {hpd}h/día</span></div>
      <div className="cardpad" style={{fontSize:13}}>
        {DAYS_KEYS.map((d,i) => {
          const entry = schedule.schedule?.[empId]?.[d];
          const ds = split.days[d];
          const line = fichaLine(entry, ds.norm, ds.compl);
          const isWork = entry?.code === "normal";
          return <div key={d} style={{display:"flex",gap:10,padding:"5px 0",borderBottom:"1px solid var(--line-2)"}}>
            <span style={{width:70,fontWeight:600,color:"var(--ink-2)",fontSize:12}}>{DAY_LABELS[d]} {dayDate(wm,i)}</span>
            <span style={{color: isWork ? "var(--ink)" : "var(--ink-3)", fontWeight: isWork ? 500 : 400}}>{line}</span>
          </div>;
        })}
        <div style={{marginTop:10,fontWeight:700,fontSize:14}}>Total: {split.total}h{split.compl > 0 ? ` (${split.norm}h + ${split.compl}h compl.)` : ""}</div>
      </div>
    </div>
  );
}
