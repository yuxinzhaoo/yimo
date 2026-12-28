export const initialRules = `先调用 get_onboarding。仅在 import_allowed 时，从用户明确说过的内容中挑选事实。
优先反复交代的偏好、进行中的项目和目标、长期行为习惯；其次是工具和技术栈、常去地点、重要人名与关系。
具体性优先于重要性。只选长期相处才知道的细节，不写套话、一次性信息、对话原文或 AI 评价和推测。
两个空间合计最多 8 条，不凑数。先整体排序再按授权空间分批，每个空间一次 import_memories，遵守 remaining 和 completed_spaces。不要用 remember 绕过审核。
每条只写一个事实，title 是稳定且具体的主题，category 是简历栏目。当前状态设 kind=status 并用 as_of 提供 YYYY-MM-DD 截至日期，正文不重复日期，不能确定时间时跳过。
健康、财务、感情、政治立场必须标 sensitive=true。任何凭证都不得提取或发送。
只报告待确认数量，请用户在 Yimo 的「这个 AI 眼中的你」逐条确认。不要把候选当成已经生效的记忆。`;

export const ongoingRules = `仅在任务需要时用相关关键词和适用空间 recall，避免无关信息。工作和对外内容只用工作空间，除非用户明确要求。
遵守用户手动模式。自动模式下，用户说记住、纠正做法、表达长期偏好、项目状态变化或第二次提起同一事实时才考虑写入。
写前先 recall 查重。同义事实静默跳过。新事实调用 remember，变化或冲突用原 id 和 version 调用 update_memory，等待用户二选一。
每条一个明确事实，不保存一次性内容、对话原文、推测或凭证。当前状态设 kind=status 并提供 as_of 日期。健康、财务、感情、政治立场标 sensitive=true，等待用户确认。`;
