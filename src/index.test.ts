import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipe } from "./index.js";

describe("createRecipe", () => {
  it("shows the mode on the thermostat's card, not on the cocoon buttons' (core spec 201)", () => {
    const action = createRecipe().actions?.find((a) => a.id === "set_mode");
    expect(action?.targets).toEqual(["thermostat"]);
  });

  it("offers cocoon and night only when their setpoint is set (core #1210)", () => {
    const options = createRecipe().actions?.find((a) => a.id === "set_mode")?.options ?? [];
    const required = Object.fromEntries(options.map((o) => [o.value, o.requiresParam]));
    expect(required).toEqual({
      eco: undefined,
      comfort: undefined,
      cocoon: "cocoonTemp",
      night: "nightTemp",
    });
  });
});

// A minimal ctx: what createInstance and set_mode touch.
function fakeCtx() {
  const state = new Map<string, unknown>();
  const handlers: { type: string; fn: (e: Record<string, unknown>) => void }[] = [];
  const ctx = {
    state: {
      get: (k: string) => state.get(k),
      set: (k: string, v: unknown) => void state.set(k, v),
      delete: (k: string) => void state.delete(k),
    },
    log: vi.fn(),
    dispatchOrder: vi.fn(async () => ({ success: true })),
    eventBus: {
      onType: (type: string, fn: (e: Record<string, unknown>) => void) => {
        handlers.push({ type, fn });
        return () => {};
      },
    },
    zoneAggregator: { getByZoneId: () => ({ motion: false }) },
    helpers: { parseDuration: () => 30 * 60_000, formatDuration: () => "30 min" },
  };
  const emit = (type: string, event: Record<string, unknown>) =>
    handlers.filter((h) => h.type === type).forEach((h) => h.fn(event));
  return { ctx, state, emit };
}

describe("set_mode for a mode that is not configured (core #1210)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  for (const mode of ["cocoon", "night"]) {
    it(`ignores ${mode} without its setpoint and keeps a manual override`, () => {
      const { ctx, state, emit } = fakeCtx();
      const handle = createRecipe().createInstance(
        { zone: "z1", thermostat: "t1", comfortTemp: 21, ecoTemp: 17 },
        ctx as never,
      );
      // Past the 5 s echo grace, the user sets 23 °C by hand: override.
      vi.advanceTimersByTime(6000);
      emit("equipment.data.changed", { equipmentId: "t1", alias: "setpoint", value: 23 });
      expect(state.get("overrideMode")).toBe(true);
      ctx.dispatchOrder.mockClear();

      handle.onAction?.("set_mode", { mode });

      expect(state.get("overrideMode")).toBe(true);
      expect(state.get("currentMode")).toBe("eco");
      expect(ctx.dispatchOrder).not.toHaveBeenCalled();
      handle.stop();
    });
  }
});

describe("eco timer and zone events that are not motion changes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it("goes to eco 30 min after motion ends, whatever else the zone reports meanwhile", () => {
    const { ctx, state, emit } = fakeCtx();
    const handle = createRecipe().createInstance(
      { zone: "z1", thermostat: "t1", comfortTemp: 20, ecoTemp: 17, timeout: "30m" },
      ctx as never,
    );
    emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: true } });
    expect(state.get("currentMode")).toBe("comfort");
    emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: false } });
    // A power or temperature change every 5 min, still no motion.
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(5 * 60_000);
      emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: false } });
    }
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });

  it("a new motion still cancels the timer", () => {
    const { ctx, state, emit } = fakeCtx();
    const handle = createRecipe().createInstance(
      { zone: "z1", thermostat: "t1", comfortTemp: 20, ecoTemp: 17, timeout: "30m" },
      ctx as never,
    );
    emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: true } });
    emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: false } });
    vi.advanceTimersByTime(20 * 60_000);
    emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: true } });
    emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: false } });
    vi.advanceTimersByTime(20 * 60_000);
    expect(state.get("currentMode")).toBe("comfort");
    vi.advanceTimersByTime(11 * 60_000);
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });
});

// ============================================================
// Presence zones (core spec 233)
// ============================================================

const ZONES: Record<string, string> = { home: "Maison", rdc: "RDC", up: "Etage 1", cave: "Sous-sol" };

/** A ctx whose zones carry a mutable motion flag and sensor count. */
function zonedCtx(sensors: Record<string, number> = { home: 4, rdc: 2, up: 1, cave: 1 }) {
  const base = fakeCtx();
  const motion: Record<string, boolean> = {};
  const exists = new Set(Object.keys(ZONES));
  const ctx = {
    ...base.ctx,
    zoneManager: {
      getById: (id: string) => (exists.has(id) ? { id, name: ZONES[id] } : null),
    },
    zoneAggregator: {
      getByZoneId: (id: string) =>
        exists.has(id) ? { motion: motion[id] ?? false, motionSensors: sensors[id] ?? 0 } : null,
    },
    equipmentManager: {
      getByIdWithDetails: () => ({
        name: "PAC",
        zoneId: "home",
        dataBindings: [],
        orderBindings: [{ alias: "setpoint" }],
      }),
    },
  };
  /** Sets a zone's motion and emits the event the aggregator would. */
  const setMotion = (zoneId: string, value: boolean) => {
    motion[zoneId] = value;
    base.emit("zone.data.changed", { zoneId, aggregatedData: { motion: value } });
  };
  const remove = (zoneId: string) => void exists.delete(zoneId);
  const logs = () => (ctx.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as string);
  return { ctx, state: base.state, setMotion, motion, remove, logs };
}

const BASE = { zone: "home", thermostat: "t1", comfortTemp: 20, ecoTemp: 17, timeout: "30m" };

describe("presence zones: validation", () => {
  const validate = (params: Record<string, unknown>, sensors?: Record<string, number>) =>
    createRecipe().validate({ ...BASE, ...params }, zonedCtx(sensors).ctx as never);

  it("skips a zone that no longer exists, so a restart keeps the instance running", () => {
    expect(() => validate({ presenceZones: ["rdc", "nope"] })).not.toThrow();
  });

  it("refuses a list where no zone exists", () => {
    expect(() => validate({ presenceZones: ["nope", "gone"] })).toThrow(/None of the presence zones/);
  });

  it("only warns when the zones hold no motion sensor at all", () => {
    expect(() => validate({ presenceZones: ["rdc", "up"] }, { home: 4, rdc: 0, up: 0 })).not.toThrow();
  });

  it("accepts a zone without sensors next to one with", () => {
    expect(() => validate({ presenceZones: ["rdc", "up"] }, { home: 4, rdc: 2, up: 0 })).not.toThrow();
  });

  it("falls back to the single-zone checks when the list is empty or missing", () => {
    expect(() => validate({ presenceZones: [] })).not.toThrow();
    expect(() => validate({})).not.toThrow();
    expect(() => validate({ zone: "nope" })).toThrow(/Zone not found: nope/);
  });
});

describe("presence zones: instance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  const start = (params: Record<string, unknown>, z = zonedCtx()) => {
    const handle = createRecipe().createInstance({ ...BASE, ...params }, z.ctx as never);
    return { ...z, handle };
  };

  it("without a list, follows the recipe's zone as before", () => {
    const { setMotion, state, logs, handle } = start({});
    setMotion("home", true);
    expect(state.get("currentMode")).toBe("comfort");
    expect(logs()).toContain("Motion detected — setpoint → 20°C (comfort)");
    handle.stop();
  });

  it("ignores motion in a zone that is not listed, the recipe's own zone included", () => {
    const { setMotion, state, handle } = start({ presenceZones: ["rdc", "up"] });
    setMotion("cave", true);
    setMotion("home", true);
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });

  it("goes to comfort on motion in a listed zone and names it", () => {
    const { setMotion, state, logs, handle } = start({ presenceZones: ["rdc", "up"] });
    setMotion("up", true);
    expect(state.get("currentMode")).toBe("comfort");
    expect(logs()).toContain("Motion detected (Etage 1) — setpoint → 20°C (comfort)");
    handle.stop();
  });

  it("starts no eco timer while another listed zone still has motion", () => {
    const { setMotion, state, handle } = start({ presenceZones: ["rdc", "up"] });
    setMotion("rdc", true);
    setMotion("up", true);
    setMotion("rdc", false);
    expect(state.get("timerExpiresAt")).toBeUndefined();
    vi.advanceTimersByTime(31 * 60_000);
    expect(state.get("currentMode")).toBe("comfort");
    handle.stop();
  });

  it("goes to eco after the timeout once every listed zone is clear", () => {
    const { setMotion, state, handle } = start({ presenceZones: ["rdc", "up"] });
    setMotion("rdc", true);
    setMotion("up", true);
    setMotion("rdc", false);
    setMotion("up", false);
    vi.advanceTimersByTime(31 * 60_000);
    expect(state.get("currentMode")).toBe("eco");
    handle.stop();
  });

  it("starts in comfort when a listed zone already has motion", () => {
    const z = zonedCtx();
    z.motion.up = true;
    const { state, handle } = start({ presenceZones: ["rdc", "up"] }, z);
    expect(state.get("currentMode")).toBe("comfort");
    handle.stop();
  });

  it("counts a deleted zone as no motion and warns once", () => {
    const { setMotion, state, remove, logs, handle } = start({ presenceZones: ["rdc", "up"] });
    remove("rdc");
    setMotion("up", true);
    setMotion("up", false);
    setMotion("up", true);
    expect(state.get("currentMode")).toBe("comfort");
    expect(logs().filter((l) => l.includes("no longer exists"))).toHaveLength(1);
    handle.stop();
  });

  it("keeps the night setpoint on motion in a listed zone", () => {
    const { setMotion, state, handle } = start({
      presenceZones: ["rdc"],
      nightTemp: 16,
      nightStart: "00:00",
      nightEnd: "23:59",
    });
    setMotion("rdc", true);
    expect(state.get("currentMode")).toBe("night");
    handle.stop();
  });
});

describe("stop reasons", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 8, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  const PARAMS = { zone: "z1", thermostat: "t1", comfortTemp: 20, ecoTemp: 17, timeout: "30m" };
  const inComfort = () => {
    const h = fakeCtx();
    const handle = createRecipe().createInstance(PARAMS, h.ctx as never);
    h.emit("zone.data.changed", { zoneId: "z1", aggregatedData: { motion: true } });
    h.ctx.dispatchOrder.mockClear();
    return { ...h, handle };
  };

  for (const reason of ["disable", "delete"] as const) {
    it(`stop("${reason}") puts a room the recipe left in comfort back to eco`, () => {
      const { ctx, handle } = inComfort();
      handle.stop(reason);
      expect(ctx.dispatchOrder).toHaveBeenCalledWith("t1", "setpoint", 17);
    });
  }

  for (const reason of ["restart", "shutdown", undefined] as const) {
    it(`stop(${reason}) sends nothing`, () => {
      const { ctx, handle } = inComfort();
      handle.stop(reason);
      expect(ctx.dispatchOrder).not.toHaveBeenCalled();
    });
  }

  for (const reason of ["disable", "delete"] as const) {
    it(`stop("${reason}") puts a room left in cocoon back to eco`, () => {
      const h = fakeCtx();
      const handle = createRecipe().createInstance({ ...PARAMS, cocoonTemp: 23 }, h.ctx as never);
      handle.onAction?.("set_mode", { mode: "cocoon" });
      expect(h.ctx.dispatchOrder).toHaveBeenCalledWith("t1", "setpoint", 23);
      h.ctx.dispatchOrder.mockClear();
      handle.stop(reason);
      expect(h.ctx.dispatchOrder).toHaveBeenCalledWith("t1", "setpoint", 17);
    });
  }

  it("stop(disable) leaves a manual setpoint alone", () => {
    const { ctx, emit, handle } = inComfort();
    vi.advanceTimersByTime(6000);
    emit("equipment.data.changed", { equipmentId: "t1", alias: "setpoint", value: 23 });
    handle.stop("disable");
    expect(ctx.dispatchOrder).not.toHaveBeenCalled();
  });
});
