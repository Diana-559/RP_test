import fs from 'node:fs';
import path from 'node:path';
import type { WorldConfig } from '../../types/schema.js';
import { isPlainObject } from './merge.js';
import { ConfigValidationError } from './loader.js';

const PRIVACY_SET = new Set(['public', 'semi_private', 'private']);
const WEEKDAY_SET = new Set(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function push(errors: string[], ok: boolean, message: string): void {
  if (!ok) errors.push(message);
}

function validTimeRange(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isFiniteNumber(value.start_minutes) &&
    isFiniteNumber(value.end_minutes) &&
    value.start_minutes >= 0 &&
    value.start_minutes <= 1440 &&
    value.end_minutes >= 0 &&
    value.end_minutes <= 1440
  );
}

/** 校验世界配置（返回错误列表）。 */
export function validateWorldConfig(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return ['世界配置顶层必须是对象'];
  const w = raw as Record<string, unknown>;

  push(errors, typeof w.world_id === 'string' && w.world_id.length > 0, 'world_id 必须是非空字符串');
  push(errors, typeof w.name === 'string' && w.name.length > 0, 'name 必须是非空字符串');
  push(errors, typeof w.starting_location_id === 'string' && w.starting_location_id.length > 0, 'starting_location_id 必须是非空字符串');
  push(errors, isPlainObject(w.card_defaults), 'card_defaults 必须是对象');

  // 时段
  if (!Array.isArray(w.periods) || w.periods.length === 0) {
    errors.push('periods 必须是非空数组');
  } else {
    const keys = new Set<string>();
    w.periods.forEach((p, i) => {
      const tag = `periods[${i}]`;
      if (!isPlainObject(p)) {
        errors.push(`${tag} 必须是对象`);
        return;
      }
      push(errors, typeof p.key === 'string' && p.key.length > 0, `${tag}.key 必须是非空字符串`);
      if (typeof p.key === 'string') {
        push(errors, !keys.has(p.key), `${tag}.key 重复: ${p.key}`);
        keys.add(p.key);
      }
      push(errors, typeof p.name === 'string', `${tag}.name 必须是字符串`);
      push(errors, validTimeRange(p), `${tag} 的 start_minutes/end_minutes 必须在 0~1440`);
    });
  }

  // 行政区
  const districtIds = new Set<string>();
  const placeIds = new Set<string>();
  const zoneToPlace = new Map<string, string>();
  if (!Array.isArray(w.districts) || w.districts.length === 0) {
    errors.push('districts 必须是非空数组');
  } else {
    w.districts.forEach((d, i) => {
      const tag = `districts[${i}]`;
      if (!isPlainObject(d)) {
        errors.push(`${tag} 必须是对象`);
        return;
      }
      push(errors, typeof d.id === 'string' && d.id.length > 0, `${tag}.id 必须是非空字符串`);
      if (typeof d.id === 'string') {
        push(errors, !districtIds.has(d.id), `${tag}.id 重复: ${d.id}`);
        districtIds.add(d.id);
      }
      push(errors, typeof d.name === 'string', `${tag}.name 必须是字符串`);
    });
  }

  // 地点与内部 zone
  if (!Array.isArray(w.places) || w.places.length === 0) {
    errors.push('places 必须是非空数组');
  } else {
    w.places.forEach((p, i) => {
      const tag = `places[${i}]`;
      if (!isPlainObject(p)) {
        errors.push(`${tag} 必须是对象`);
        return;
      }
      push(errors, typeof p.id === 'string' && p.id.length > 0, `${tag}.id 必须是非空字符串`);
      if (typeof p.id === 'string') {
        push(errors, !placeIds.has(p.id), `${tag}.id 重复: ${p.id}`);
        placeIds.add(p.id);
      }
      push(errors, typeof p.name === 'string', `${tag}.name 必须是字符串`);
      push(errors, typeof p.district_id === 'string' && districtIds.has(p.district_id), `${tag}.district_id 必须引用已存在的行政区`);
      push(errors, typeof p.privacy === 'string' && PRIVACY_SET.has(p.privacy), `${tag}.privacy 必须是 public/semi_private/private`);
      push(errors, typeof p.description === 'string', `${tag}.description 必须是字符串`);
      if (p.open_hours !== undefined && p.open_hours !== null) {
        push(errors, validTimeRange(p.open_hours), `${tag}.open_hours 必须为 null 或 { start_minutes, end_minutes }`);
      }
      if (p.access_rule !== undefined && p.access_rule !== null) {
        if (!isPlainObject(p.access_rule)) {
          errors.push(`${tag}.access_rule 必须是对象`);
        } else if (p.access_rule.type === 'permission_required') {
          push(errors, typeof p.access_rule.gate_character_id === 'string' && p.access_rule.gate_character_id.length > 0, `${tag}.access_rule.gate_character_id 必须是非空字符串`);
          if (p.access_rule.min_trust !== undefined) {
            push(errors, isFiniteNumber(p.access_rule.min_trust), `${tag}.access_rule.min_trust 必须是数字`);
          }
          if (p.access_rule.or_flags !== undefined) {
            push(errors, Array.isArray(p.access_rule.or_flags) && p.access_rule.or_flags.every((f) => typeof f === 'string'), `${tag}.access_rule.or_flags 必须是字符串数组`);
          }
        } else if (p.access_rule.type !== 'public') {
          errors.push(`${tag}.access_rule.type 非法`);
        }
      }
      if (p.zones !== undefined) {
        if (!Array.isArray(p.zones)) {
          errors.push(`${tag}.zones 必须是数组`);
        } else {
          p.zones.forEach((z, j) => {
            const ztag = `${tag}.zones[${j}]`;
            if (!isPlainObject(z)) {
              errors.push(`${ztag} 必须是对象`);
              return;
            }
            push(errors, typeof z.id === 'string' && z.id.length > 0, `${ztag}.id 必须是非空字符串`);
            push(errors, typeof z.name === 'string', `${ztag}.name 必须是字符串`);
            if (typeof z.id === 'string') {
              push(errors, !zoneToPlace.has(z.id) && !placeIds.has(z.id) && !districtIds.has(z.id), `${ztag}.id 与已有地点/行政区重复: ${z.id}`);
              zoneToPlace.set(z.id, typeof p.id === 'string' ? p.id : '');
            }
          });
        }
      }
    });
  }

  // 图边
  const nodeIds = new Set<string>([...districtIds, ...placeIds]);
  if (!Array.isArray(w.edges)) {
    errors.push('edges 必须是数组');
  } else {
    w.edges.forEach((e, i) => {
      const tag = `edges[${i}]`;
      if (!isPlainObject(e)) {
        errors.push(`${tag} 必须是对象`);
        return;
      }
      push(errors, typeof e.from === 'string' && nodeIds.has(e.from), `${tag}.from 必须引用行政区或地点`);
      push(errors, typeof e.to === 'string' && nodeIds.has(e.to), `${tag}.to 必须引用行政区或地点`);
      push(errors, isFiniteNumber(e.walk_minutes) && e.walk_minutes > 0, `${tag}.walk_minutes 必须 > 0`);
      if (e.transit_minutes !== undefined && e.transit_minutes !== null) {
        push(errors, isFiniteNumber(e.transit_minutes) && e.transit_minutes >= 0, `${tag}.transit_minutes 必须 >= 0 或 null`);
      }
    });
  }

  // 起始地点
  if (typeof w.starting_location_id === 'string') {
    const known = districtIds.has(w.starting_location_id) || placeIds.has(w.starting_location_id) || zoneToPlace.has(w.starting_location_id);
    push(errors, known, `starting_location_id 未在 districts/places/zones 中定义: ${w.starting_location_id}`);
  }

  // 天气规则
  if (!Array.isArray(w.weather_rules)) {
    errors.push('weather_rules 必须是数组');
  } else {
    w.weather_rules.forEach((r, i) => {
      const tag = `weather_rules[${i}]`;
      if (!isPlainObject(r)) {
        errors.push(`${tag} 必须是对象`);
        return;
      }
      push(errors, typeof r.from_weather === 'string', `${tag}.from_weather 必须是字符串或 '*'`);
      if (r.period !== undefined) push(errors, typeof r.period === 'string', `${tag}.period 必须是字符串`);
      if (!Array.isArray(r.choices) || r.choices.length === 0) {
        errors.push(`${tag}.choices 必须是非空数组`);
      } else {
        r.choices.forEach((c, j) => {
          if (!isPlainObject(c)) {
            errors.push(`${tag}.choices[${j}] 必须是对象`);
            return;
          }
          push(errors, typeof c.weather === 'string' && c.weather.length > 0, `${tag}.choices[${j}].weather 必须是非空字符串`);
          push(errors, isFiniteNumber(c.weight) && c.weight > 0, `${tag}.choices[${j}].weight 必须 > 0`);
        });
      }
    });
  }

  // start
  if (w.start !== undefined) {
    if (!isPlainObject(w.start)) {
      errors.push('start 必须是对象');
    } else {
      if (w.start.day !== undefined) push(errors, isFiniteNumber(w.start.day) && w.start.day >= 1, 'start.day 必须 >= 1');
      if (w.start.weekday !== undefined) push(errors, typeof w.start.weekday === 'string' && WEEKDAY_SET.has(w.start.weekday), 'start.weekday 非法');
      if (w.start.time_minutes !== undefined) push(errors, isFiniteNumber(w.start.time_minutes) && w.start.time_minutes >= 0 && w.start.time_minutes < 1440, 'start.time_minutes 必须在 0~1439');
      if (w.start.weather !== undefined) push(errors, typeof w.start.weather === 'string', 'start.weather 必须是字符串');
    }
  }

  return errors;
}

/** 文件系统世界配置加载器 */
export class WorldLoader {
  private readonly cache = new Map<string, WorldConfig>();

  constructor(private readonly worldsRoot: string) {}

  listWorldIds(): string[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.worldsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(this.worldsRoot, e.name, 'world.json')))
      .map((e) => e.name)
      .sort();
  }

  loadWorld(worldId: string): WorldConfig {
    const cached = this.cache.get(worldId);
    if (cached) return cached;
    const filePath = path.join(this.worldsRoot, worldId, 'world.json');
    let text: string;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new Error(`无法读取世界配置 ${filePath}: ${(err as Error).message}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`世界配置不是合法 JSON ${filePath}: ${(err as Error).message}`);
    }
    const errors = validateWorldConfig(raw);
    if (errors.length > 0) {
      throw new ConfigValidationError(`世界 ${worldId} 校验失败`, errors);
    }
    const config = raw as WorldConfig;
    if (config.world_id !== worldId) {
      throw new Error(`世界目录 ${worldId} 与 world.json 中的 world_id (${config.world_id}) 不一致`);
    }
    this.cache.set(worldId, config);
    return config;
  }
}
