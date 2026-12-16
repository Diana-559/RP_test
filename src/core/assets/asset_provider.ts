import type { CharacterCardConfig, WorldConfig } from '../../types/schema.js';
import { CardLoader } from '../card_loader/loader.js';
import { WorldLoader } from '../card_loader/world_loader.js';
import { WorldMap } from '../world_map/map.js';

export interface KernelAssets {
  world: WorldConfig;
  map: WorldMap;
  cards: Record<string, CharacterCardConfig>;
}

/** 内核所需的资产来源（世界配置 + 角色卡 + 地图） */
export interface AssetProvider {
  loadAssets(worldId: string, characterIds: readonly string[]): KernelAssets;
}

export interface WorldSummary {
  world_id: string;
  name: string;
  description: string;
}

export interface CardSummary {
  card_id: string;
  name: string;
}

/** 从 data/worlds 与 data/cards 读取资产的文件系统实现 */
export class FileAssetProvider implements AssetProvider {
  private readonly worldLoader: WorldLoader;
  private readonly loaders = new Map<string, CardLoader>();
  private readonly worldCache = new Map<string, WorldConfig>();

  constructor(
    private readonly worldsRoot: string,
    private readonly cardsRoot: string,
  ) {
    this.worldLoader = new WorldLoader(worldsRoot);
  }

  private getWorld(worldId: string): WorldConfig {
    let world = this.worldCache.get(worldId);
    if (!world) {
      world = this.worldLoader.loadWorld(worldId);
      this.worldCache.set(worldId, world);
    }
    return world;
  }

  private getCardLoader(worldId: string): CardLoader {
    let loader = this.loaders.get(worldId);
    if (!loader) {
      loader = new CardLoader({ cardsRoot: this.cardsRoot, defaults: this.getWorld(worldId).card_defaults });
      this.loaders.set(worldId, loader);
    }
    return loader;
  }

  loadAssets(worldId: string, characterIds: readonly string[]): KernelAssets {
    const world = this.getWorld(worldId);
    const loader = this.getCardLoader(worldId);
    const cards: Record<string, CharacterCardConfig> = {};
    for (const id of characterIds) cards[id] = loader.loadCard(id);
    return { world, map: new WorldMap(world), cards };
  }

  listWorlds(): WorldSummary[] {
    return this.worldLoader.listWorldIds().map((id) => {
      const world = this.getWorld(id);
      return { world_id: id, name: world.name, description: world.description ?? '' };
    });
  }

  /** 可作为玩家可攻略角色列出的卡（排除 meta.template 标记的模板卡） */
  listPlayableCards(worldId: string): CardSummary[] {
    const loader = this.getCardLoader(worldId);
    const out: CardSummary[] = [];
    for (const id of loader.listCardIds()) {
      try {
        const card = loader.loadCard(id);
        // 模板卡用 meta.template 指向自身 card_id 标记；
        // 继承模板的子卡会继承 meta.template 字段，但值不等于自己的 card_id，仍视为可玩角色。
        const templateMarker = card.meta?.template;
        if (typeof templateMarker === 'string' && templateMarker === card.card_id) continue;
        out.push({ card_id: id, name: card.name });
      } catch {
        // 模板卡或无效卡不阻塞列表
      }
    }
    return out;
  }
}
