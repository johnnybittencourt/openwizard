// Single source of product identity. Renaming the product also means package.json, package-lock.json,
// ui/public/icon.svg and the docs (README, docs/).
import brand from './brand.json' with { type: 'json' }

export const BRAND = brand
