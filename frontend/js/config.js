// 全局常量。后端与前端同源部署，API 用相对路径。
export const API_BASE = '';

// UUIDv5 命名空间：前后端共用，不可修改（见需求文档第三章）
export const UUID_NS = '8a3f2c10-5d4e-4b6a-9f1e-7c2d3b4a5e6f';

// 唯一的循环配置主键
export const CFG_ID = 'default';

export const LIMITS = {
  titleMax: 40,
  noteMax: 500,
  categoryMax: 20,
  dayNameMax: 12,
  targetMax: 1440,
  cycleMax: 60,
  overflowFactor: 10,
};

export const APP_VERSION = '1.2';
