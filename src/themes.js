/** D2 内置主题。id 直接传给编译器的 `themeID`。 */
export const THEMES = [
  { id: 'auto', name: '自动（跟随界面明暗）' },
  { id: 'source', name: '跟随源码（vars.d2-config）' },
  { id: 0, name: '0 · Neutral Default', group: '浅色' },
  { id: 1, name: '1 · Neutral Grey', group: '浅色' },
  { id: 2, name: '2 · Flagship Terrastruct', group: '浅色' },
  { id: 3, name: '3 · Cool Classics', group: '浅色' },
  { id: 4, name: '4 · Mixed Berry Blue', group: '浅色' },
  { id: 5, name: '5 · Grape Soda', group: '浅色' },
  { id: 6, name: '6 · Aubergine', group: '浅色' },
  { id: 7, name: '7 · Colorblind Clear', group: '浅色' },
  { id: 8, name: '8 · Vanilla Nitro Cola', group: '浅色' },
  { id: 100, name: '100 · Orange Creamsicle', group: '浅色' },
  { id: 101, name: '101 · Shirley Temple', group: '浅色' },
  { id: 102, name: '102 · Earth Tones', group: '浅色' },
  { id: 103, name: '103 · Everglade Green', group: '浅色' },
  { id: 104, name: '104 · Buttered Toast', group: '浅色' },
  { id: 105, name: '105 · Dark Mauve', group: '深色' },
  { id: 106, name: '106 · Dark Violet', group: '深色' },
  { id: 200, name: '200 · Dark Flagship Terrastruct', group: '深色' },
  { id: 201, name: '201 · Dark Cool Classics', group: '深色' },
  { id: 202, name: '202 · Dark Mixed Berry Blue', group: '深色' },
];

/** 界面明暗对应的默认图主题 */
export const AUTO_THEME = { light: 0, dark: 200 };

/** 某个 D2 主题 id 是不是深色（导出 PNG 时用来铺底色） */
export function themeIsDark(id) {
  const found = THEMES.find((t) => t.id === id);
  if (found) return found.group === '深色';
  return Number(id) >= 200 || id === 105 || id === 106;
}
