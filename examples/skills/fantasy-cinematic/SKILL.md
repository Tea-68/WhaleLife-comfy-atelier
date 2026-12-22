# 电影感奇幻写实（示例技能，可按你的工作流改写）

## 何时使用

用户要求写实或半写实的奇幻人物、旅行者、史诗场景、电影剧照质感时使用。
用户要求二次元平涂、像素图标、纯文字海报或界面设计时不要使用。

## 写提示词的顺序

1. 先写主体：成年角色的外观、服装、动作、视线与情绪；不要堆无关身份标签。
2. 再写环境和叙事细节：地点、天气、时间、前景/中景/远景里发生的动作。
3. 写镜头：例如 `medium shot`, `three-quarter view`, `low-angle`, `85mm lens`。
4. 写光色材质：主光方向、冷暖对比、空气里悬浮的雨雾/尘埃、金属/皮革/织物。
5. 最后写画质词，少而准；不要堆一长串冲突的风格词。

## 这个工作流的注意点（示例）

- 具体数值以 Comfy 工坊「内置参数说明」为准；如果工作流是蒸馏模型且 steps=4/8，不要因为用户说“更精细”就盲目翻倍步数，优先增加描述细节。
- 若有独立可编辑负面文本，只放真正想避免的伪影；不要把用户的主体或正常服饰写进负面。
- 有非局部 `KSamplerAdvanced` 时它的采样区间保持原样，不要尝试绕过开关写其它节点参数。

## 示例

用户：画一个雨夜霓虹街角的成年女剑客，横版，电影感。

提示词骨架：
`cinematic film still, adult female swordsman, weathered leather coat, rain-soaked hair, standing at a neon-lit street corner, reflections on wet asphalt, magenta signs against cold cyan moonlight, distant steam rising from vents, medium full shot, 35mm lens, shallow depth of field, realistic skin texture, dramatic rim light`

## 迭代经验

- 把每次效果好的具体光线/镜头词记录在这里；不要只写“史诗感”“超级好看”等抽象评价。
- 参考文件可放在 `references/`，例如风格词表和负面词；Agent 需要时会按路径读取。

