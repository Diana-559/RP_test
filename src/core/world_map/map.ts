import type {
  CharacterRuntimeState,
  District,
  MapEdge,
  Place,
  WorldConfig,
  WorldState,
  Zone,
} from '../../types/schema.js';
import { formatTime, isTimeInRange } from '../../utils/time.js';

export type MoveMode = 'walk' | 'transit';

export interface ResolvedLocation {
  location_id: string;
  kind: 'district' | 'place' | 'zone';
  name: string;
  description: string;
  atmosphere?: string;
  /** 所属图节点（place 或 district）；Dijkstra 在该层图上运行 */
  node_id: string;
  district_id?: string;
  place?: Place;
  zone?: Zone;
  district?: District;
}

export interface RouteResult {
  found: boolean;
  /** 分钟；不可达时为 Infinity */
  minutes: number;
  /** 图节点序列（from 节点 → … → to 节点） */
  path: string[];
}

export interface EnterCheck {
  allowed: boolean;
  reason?: string;
}

interface AdjEdge {
  to: string;
  minutes: number;
}

/** 地图与寻路引擎（对应蓝图 2.2） */
export class WorldMap {
  private readonly districts = new Map<string, District>();
  private readonly places = new Map<string, Place>();
  private readonly zones = new Map<string, { zone: Zone; place: Place }>();
  private readonly walkAdj = new Map<string, AdjEdge[]>();
  private readonly transitAdj = new Map<string, AdjEdge[]>();
  private readonly nodeIds: string[] = [];

  constructor(private readonly world: WorldConfig) {
    for (const d of world.districts) this.districts.set(d.id, d);
    for (const p of world.places) {
      this.places.set(p.id, p);
      for (const z of p.zones ?? []) this.zones.set(z.id, { zone: z, place: p });
    }
    for (const id of [...this.districts.keys(), ...this.places.keys()]) {
      this.nodeIds.push(id);
      this.walkAdj.set(id, []);
      this.transitAdj.set(id, []);
    }
    this.nodeIds.sort();
    for (const edge of world.edges) this.addEdge(edge);
  }

  private addEdge(edge: MapEdge): void {
    const walk = edge.walk_minutes;
    const transit = edge.transit_minutes ?? edge.walk_minutes;
    this.pushEdge(this.walkAdj, edge, walk, !!edge.directed);
    this.pushEdge(this.transitAdj, edge, transit, !!edge.directed);
  }

  private pushEdge(adj: Map<string, AdjEdge[]>, edge: MapEdge, minutes: number, directed: boolean): void {
    adj.get(edge.from)?.push({ to: edge.to, minutes });
    if (!directed) adj.get(edge.to)?.push({ to: edge.from, minutes });
  }

  getWorldConfig(): WorldConfig {
    return this.world;
  }

  resolve(locationId: string): ResolvedLocation | null {
    const district = this.districts.get(locationId);
    if (district) {
      return {
        location_id: district.id,
        kind: 'district',
        name: district.name,
        description: district.description ?? '',
        node_id: district.id,
        district_id: district.id,
        district,
      };
    }
    const place = this.places.get(locationId);
    if (place) {
      return {
        location_id: place.id,
        kind: 'place',
        name: place.name,
        description: place.description,
        atmosphere: place.atmosphere,
        node_id: place.id,
        district_id: place.district_id,
        place,
      };
    }
    const z = this.zones.get(locationId);
    if (z) {
      return {
        location_id: z.zone.id,
        kind: 'zone',
        name: z.zone.name,
        description: z.zone.description ?? '',
        atmosphere: z.place.atmosphere,
        node_id: z.place.id,
        district_id: z.place.district_id,
        place: z.place,
        zone: z.zone,
      };
    }
    return null;
  }

  getPlace(placeId: string): Place | undefined {
    return this.places.get(placeId);
  }

  getZone(zoneId: string): Zone | undefined {
    return this.zones.get(zoneId)?.zone;
  }

  getPlaceOf(locationId: string): Place | undefined {
    const p = this.places.get(locationId);
    if (p) return p;
    return this.zones.get(locationId)?.place;
  }

  getDistrictIdOf(locationId: string): string | undefined {
    const r = this.resolve(locationId);
    return r?.district_id;
  }

  getDistrictOf(locationId: string): District | undefined {
    const id = this.getDistrictIdOf(locationId);
    return id ? this.districts.get(id) : undefined;
  }

  getName(locationId: string): string {
    return this.resolve(locationId)?.name ?? locationId;
  }

  getNodeId(locationId: string): string | null {
    return this.resolve(locationId)?.node_id ?? null;
  }

  getDistricts(): District[] {
    return [...this.districts.values()];
  }

  getPlaces(): Place[] {
    return [...this.places.values()];
  }

  getPlacesInDistrict(districtId: string): Place[] {
    return this.world.places.filter((p) => p.district_id === districtId);
  }

  /** 玩家可自由进入的公共/半私密地点（privacy !== private 且当前开放） */
  getPublicOpenPlacesInDistrict(districtId: string, worldState: Pick<WorldState, 'time_minutes'>): Place[] {
    return this.getPlacesInDistrict(districtId).filter(
      (p) => p.privacy !== 'private' && this.isPlaceOpen(p, worldState.time_minutes),
    );
  }

  /** 所有地点 id（行政区、地点与内部 zone） */
  getAllLocationIds(): string[] {
    return [...this.districts.keys(), ...this.places.keys(), ...this.zones.keys()];
  }

  isPlaceOpen(place: Place, time_minutes: number): boolean {
    if (!place.open_hours) return true;
    return isTimeInRange(time_minutes, place.open_hours.start_minutes, place.open_hours.end_minutes);
  }

  /** 仅校验营业时间（不校验准入权限），对应蓝图里的 isOpen */
  isOpen(locationId: string, worldState: Pick<WorldState, 'time_minutes'>): boolean {
    const resolved = this.resolve(locationId);
    if (!resolved) return false;
    if (resolved.kind === 'district') return true;
    return resolved.place ? this.isPlaceOpen(resolved.place, worldState.time_minutes) : false;
  }

  openHoursLabel(locationId: string): string {
    const place = this.getPlaceOf(locationId);
    if (!place) return '全天开放';
    if (!place.open_hours) return '全天开放';
    return `${formatTime(place.open_hours.start_minutes)}–${formatTime(place.open_hours.end_minutes)}${place.open_hours.start_minutes > place.open_hours.end_minutes ? '（次日）' : ''}`;
  }

  /**
   * 蓝图 2.2 canEnter：
   *  1. 校验 open_hours（支持跨零点）
   *  2. 校验 access_rule.permission_required：对应角色关系 trust >= min_trust 或命中 or_flags
   */
  canEnter(
    locationId: string,
    worldState: Pick<WorldState, 'time_minutes'>,
    characters: Record<string, CharacterRuntimeState>,
  ): EnterCheck {
    const resolved = this.resolve(locationId);
    if (!resolved) return { allowed: false, reason: '地点不存在' };
    if (resolved.kind === 'district') return { allowed: true };
    const place = resolved.place;
    if (!place) return { allowed: false, reason: '地点不存在' };

    if (!this.isPlaceOpen(place, worldState.time_minutes)) {
      return { allowed: false, reason: `${place.name}当前不营业（营业时间 ${this.openHoursLabel(place.id)}）` };
    }

    const rule = place.access_rule;
    if (!rule || rule.type === 'public') return { allowed: true };

    const gate = characters[rule.gate_character_id];
    const defaultReason = `对方尚未邀请你进入（需要 ${this.getName(rule.gate_character_id)} 的许可）`;
    const denyReason = rule.deny_reason ?? defaultReason;
    if (!gate) return { allowed: false, reason: denyReason };

    const trustOk = rule.min_trust !== undefined && gate.relationship.attributes.trust >= rule.min_trust;
    const flagOk = (rule.or_flags ?? []).some((flag) => gate.relationship.flags.includes(flag));
    if (trustOk || flagOk) return { allowed: true };
    return { allowed: false, reason: denyReason };
  }

  /** 从 a 到 b 的最短路径（按 mode 选边权；transit_minutes 缺失回退 walk_minutes） */
  findRoute(fromLocationId: string, toLocationId: string, mode: MoveMode = 'walk'): RouteResult {
    const from = this.resolve(fromLocationId);
    const to = this.resolve(toLocationId);
    if (!from || !to) return { found: false, minutes: Infinity, path: [] };

    // 同一地点：0 分钟
    if (from.location_id === to.location_id) {
      return { found: true, minutes: 0, path: [from.node_id] };
    }
    // 同属一个 place（含 zone 之间）：固定 1 分钟
    if (from.place && to.place && from.place.id === to.place.id) {
      return { found: true, minutes: 1, path: [from.node_id] };
    }
    return this.dijkstra(from.node_id, to.node_id, mode);
  }

  /**
   * 跨层级通勤耗时：
   *  - 同地点 0 分钟；同 place 1 分钟；否则 Dijkstra（蓝图 2.2）
   *  - 不可达返回 Infinity
   */
  commuteMinutes(fromLocationId: string, toLocationId: string, mode: MoveMode = 'walk'): number {
    return this.findRoute(fromLocationId, toLocationId, mode).minutes;
  }

  private dijkstra(fromNode: string, toNode: string, mode: MoveMode): RouteResult {
    if (fromNode === toNode) return { found: true, minutes: 0, path: [fromNode] };
    const adj = mode === 'transit' ? this.transitAdj : this.walkAdj;
    const dist = new Map<string, number>();
    const prev = new Map<string, string>();
    const visited = new Set<string>();
    dist.set(fromNode, 0);

    while (true) {
      let current: string | null = null;
      let best = Infinity;
      for (const node of this.nodeIds) {
        if (visited.has(node)) continue;
        const d = dist.get(node);
        if (d === undefined) continue;
        if (d < best || (d === best && (current === null || node < current))) {
          best = d;
          current = node;
        }
      }
      if (current === null) break;
      visited.add(current);
      if (current === toNode) break;
      for (const edge of adj.get(current) ?? []) {
        if (visited.has(edge.to)) continue;
        const candidate = best + edge.minutes;
        const old = dist.get(edge.to);
        if (old === undefined || candidate < old) {
          dist.set(edge.to, candidate);
          prev.set(edge.to, current);
        }
      }
    }

    const total = dist.get(toNode);
    if (total === undefined) return { found: false, minutes: Infinity, path: [] };
    const path: string[] = [toNode];
    let cur = toNode;
    while (cur !== fromNode) {
      const p = prev.get(cur);
      if (p === undefined) break;
      path.unshift(p);
      cur = p;
    }
    return { found: true, minutes: total, path };
  }
}
