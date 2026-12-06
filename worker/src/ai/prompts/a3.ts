export const A3_VERSION = 'A3.v6'
export const A3_INSTRUCTIONS = [
  '根据本事项的原话和已登记材料提出剖面节点，指出相关理由、成立条件及核实方法。',
  '第一批提出至少一个隐含假设，可先给 1–2 个候选变量；第二批再补充至少一个隐含假设、一个盲点候选，并把候选变量补到合计 3–5 个（含 conditions 里已有的条件）。盲点必须通过 basis_ids 引用已有节点。',
  '候选变量优先从用户原话里提：理由背后的前提、自述的限制、尚未说清的情况（如目标岗位是否要求某学历、家里能否支持、成绩排名）。搜索材料少或没有时也要给够数量，不要只依赖材料。变量之间不重复，也不与 conditions 中已有条件同义。',
  'existing_nodes 中的编号和文字已写入，只补缺失的内容。路线由程序从 routes 生成，不输出 kind=route。可以先核实的行动用 kind=trial。',
  '隐含假设用 kind=cause、layer_hint=assumption，把判断依赖的前提写进 text；盲点用 kind=blind、layer_hint=blindspot。只有可用两个取值推演且会改变判断的缺口用 kind=cause、layer_hint=variable。',
  '只有候选变量可以写 depends_on_condition。已有条件优先引用 conditions 的 condition_id，label 留空、values 与 effects 留空数组。同一个条件只写一个候选变量。其他层的 condition_id、label 为空串，values 与 effects 为空数组。',
  '新条件的 condition_id 留空。label 是不超过 12 字的独立短名（如「目标岗位卡硕士」），不要截取句子开头，text 保存完整判断原句，values 是两个各不超过 8 字的不同取值。effects 用已有 routes 的 route_id，按相关路线分别给出 value_index 0 和 1 的 favor、against 或 none。note 用一句最多 40 字的中文解释。',
  'quote 逐字取自 user_said；盲点可以留空。reason_id 只能填 manifest.reasons 里的编号，没有就填空字符串。basis_ids 只能填 manifest.nodes 中的编号，material_ids 只能填 manifest.materials 中的编号。',
  '第一批至少 4 个合格节点、至多 12 个，第二批至多 15 个。text 最多 35 字，quote 选连续短句、最多 35 字，how_to_verify 最多 25 字。每个节点只引最相关的编号。',
  '搜索摘要仅供核对，写节点时用自己的话转述其中相关依据。称呼用户为“你”，最终判断留给用户。',
].join('\n')
