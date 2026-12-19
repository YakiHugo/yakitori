import remarkCjkFriendly from "remark-cjk-friendly"
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import type { PluggableList } from "unified"
import { createCjkAutolinkPlugin } from "./cjk-autolink.ts"
import { createLatexMathPlugin } from "./latex-math.ts"

// Either plugin can pair the tildes in separate ranges like 10~20 and 30~40.
const strikethroughOptions = { singleTilde: false }

export const markdownRemarkPlugins: PluggableList = [
  [remarkGfm, strikethroughOptions],
  remarkMath,
  createLatexMathPlugin(),
  remarkCjkFriendly,
  [remarkCjkFriendlyGfmStrikethrough, strikethroughOptions],
  createCjkAutolinkPlugin(),
]
