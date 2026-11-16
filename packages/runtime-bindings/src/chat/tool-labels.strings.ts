/**
 * Centralised user-visible strings for tool-call labelling.
 *
 * The shape is `{ locale: { key: template } }`. Templates support `{name}`
 * placeholders resolved by ``t()`` in ``tool-labels.ts``. English and zh-CN
 * are shipped today; new locales are a drop-in.
 */
export type ToolLabelStringKey =
	| 'read_file.present'
	| 'read_file.past'
	| 'write_file.present'
	| 'write_file.past'
	| 'edit_file.present'
	| 'edit_file.past'
	| 'list_directory.present'
	| 'list_directory.past'
	| 'glob.present'
	| 'glob.past'
	| 'grep.present'
	| 'grep.past'
	| 'execute.present'
	| 'execute.past'
	| 'run_in_background.present'
	| 'run_in_background.past'
	| 'read_output.present'
	| 'read_output.past'
	| 'kill_shell.present'
	| 'kill_shell.past'
	| 'list_shells.present'
	| 'list_shells.past'
	| 'fetch.present'
	| 'fetch.past'
	| 'web_search.present'
	| 'web_search.past'
	| 'read_todos.present'
	| 'read_todos.past'
	| 'write_todos.present'
	| 'write_todos.past'
	| 'add_todo.present'
	| 'add_todo.past'
	| 'update_todo_status.present'
	| 'update_todo_status.past'
	| 'remove_todo.present'
	| 'remove_todo.past'
	| 'read_memory.present'
	| 'read_memory.past'
	| 'list_memory.present'
	| 'list_memory.past'
	| 'read_memory_entry.present'
	| 'read_memory_entry.past'
	| 'write_memory_entry.present'
	| 'write_memory_entry.past'
	| 'append_memory.present'
	| 'append_memory.past'
	| 'forget_memory_entry.present'
	| 'forget_memory_entry.past'
	| 'read_active_plan.present'
	| 'read_active_plan.past'
	| 'list_plans.present'
	| 'list_plans.past'
	| 'write_plan.present'
	| 'write_plan.past'
	| 'create_artifact.present'
	| 'create_artifact.past'
	| 'list_artifacts.present'
	| 'list_artifacts.past'
	| 'view_artifact.present'
	| 'view_artifact.past'
	| 'rename_artifact.present'
	| 'rename_artifact.past'
	| 'show_html.present'
	| 'show_html.past'
	| 'edit_plan.present'
	| 'edit_plan.past'
	| 'ask_user_question.present'
	| 'ask_user_question.past'
	| 'task.present'
	| 'task.past'
	| 'search_memory.present'
	| 'search_memory.past'
	| 'search_transcript.present'
	| 'search_transcript.past'
	| 'read_transcript.present'
	| 'read_transcript.past'
	| 'list_skills.present'
	| 'list_skills.past'
	| 'load_skill.present'
	| 'load_skill.past'
	| 'read_skill_resource.present'
	| 'read_skill_resource.past'
	| 'run_skill_script.present'
	| 'run_skill_script.past'
	| 'current_time.present'
	| 'current_time.past'
	| 'check_task.present'
	| 'check_task.past'
	| 'answer_subagent.present'
	| 'answer_subagent.past'
	| 'list_active_tasks.present'
	| 'list_active_tasks.past'
	| 'wait_tasks.present'
	| 'wait_tasks.past'
	| 'cancel_task.present'
	| 'cancel_task.past'
	| 'desktop_ping.present'
	| 'desktop_ping.past'
	| 'desktop_echo.present'
	| 'desktop_echo.past'
	| 'desktop_sleep.present'
	| 'desktop_sleep.past'
	| 'tool_call.stopped'
	| 'approval.execute.inline'
	| 'approval.run_in_background.inline'
	| 'approval.write_file.inline'
	| 'approval.edit_file.inline'
	| 'approval.read_file.inline'
	| 'approval.fetch.inline';

export type ToolLabelLocale = 'en' | 'zh-CN';

export const TOOL_LABEL_STRINGS: Record<ToolLabelLocale, Record<ToolLabelStringKey, string>> = {
	en: {
		'read_file.present': 'Reading',
		'read_file.past': 'Read',
		'write_file.present': 'Writing',
		'write_file.past': 'Wrote',
		'edit_file.present': 'Editing',
		'edit_file.past': 'Edited',
		'list_directory.present': 'Listing directory',
		'list_directory.past': 'Listed directory',
		// glob matches file *names*, grep matches file *contents*, web_search
		// leaves the machine — three verbs a reader can tell apart mid-skim.
		'glob.present': 'Finding files',
		'glob.past': 'Found files',
		'grep.present': 'Searching code for',
		'grep.past': 'Searched code for',
		'execute.present': 'Running command',
		'execute.past': 'Ran command',
		'run_in_background.present': 'Starting background shell',
		'run_in_background.past': 'Started background shell',
		'read_output.present': 'Reading background shell output',
		'read_output.past': 'Read background shell output',
		'kill_shell.present': 'Stopping background shell',
		'kill_shell.past': 'Stopped background shell',
		'list_shells.present': 'Listing background shells',
		'list_shells.past': 'Listed background shells',
		'fetch.present': 'Fetching',
		'fetch.past': 'Fetched',
		'web_search.present': 'Searching the web',
		'web_search.past': 'Searched the web',
		'read_todos.present': 'Reading todos',
		'read_todos.past': 'Read todos',
		'write_todos.present': 'Updating todos',
		'write_todos.past': 'Updated todos',
		'add_todo.present': 'Adding todo',
		'add_todo.past': 'Added todo',
		'update_todo_status.present': 'Updating todo',
		'update_todo_status.past': 'Updated todo',
		'remove_todo.present': 'Removing todo',
		'remove_todo.past': 'Removed todo',
		'read_memory.present': 'Reading memory',
		'read_memory.past': 'Read memory',
		'list_memory.present': 'Listing memory',
		'list_memory.past': 'Listed memory',
		'read_memory_entry.present': 'Reading memory entry',
		'read_memory_entry.past': 'Read memory entry',
		'write_memory_entry.present': 'Writing memory entry',
		'write_memory_entry.past': 'Wrote memory entry',
		'append_memory.present': 'Appending memory',
		'append_memory.past': 'Appended memory',
		'forget_memory_entry.present': 'Forgetting memory entry',
		'forget_memory_entry.past': 'Forgot memory entry',
		'read_active_plan.present': 'Reading plan',
		'read_active_plan.past': 'Read plan',
		'list_plans.present': 'Listing plans',
		'list_plans.past': 'Listed plans',
		'write_plan.present': 'Writing plan',
		'write_plan.past': 'Wrote plan',
		'create_artifact.present': 'Creating artifact',
		'create_artifact.past': 'Created artifact',
		'list_artifacts.present': 'Listing artifacts',
		'list_artifacts.past': 'Listed artifacts',
		'view_artifact.present': 'Looking at artifact',
		'view_artifact.past': 'Looked at artifact',
		'rename_artifact.present': 'Renaming artifact',
		'rename_artifact.past': 'Renamed artifact',
		'show_html.present': 'Showing',
		'show_html.past': 'Showed',
		'edit_plan.present': 'Editing plan',
		'edit_plan.past': 'Edited plan',
		'ask_user_question.present': 'Asking user question',
		'ask_user_question.past': 'Asked user question',
		'task.present': 'Delegating to subagent',
		'task.past': 'Delegated to subagent',
		'search_memory.present': 'Searching memory',
		'search_memory.past': 'Searched memory',
		'search_transcript.present': 'Searching the conversation',
		'search_transcript.past': 'Searched the conversation',
		'read_transcript.present': 'Reading earlier conversation',
		'read_transcript.past': 'Read earlier conversation',
		'list_skills.present': 'Listing skills',
		'list_skills.past': 'Listed skills',
		'load_skill.present': 'Loading skill',
		'load_skill.past': 'Loaded skill',
		'read_skill_resource.present': 'Reading skill resource',
		'read_skill_resource.past': 'Read skill resource',
		'run_skill_script.present': 'Running skill script',
		'run_skill_script.past': 'Ran skill script',
		'current_time.present': 'Checking the time',
		'current_time.past': 'Checked the time',
		'check_task.present': 'Checking subagent',
		'check_task.past': 'Checked subagent',
		'answer_subagent.present': 'Answering subagent',
		'answer_subagent.past': 'Answered subagent',
		'list_active_tasks.present': 'Listing subagent tasks',
		'list_active_tasks.past': 'Listed subagent tasks',
		'wait_tasks.present': 'Waiting for subagents',
		'wait_tasks.past': 'Waited for subagents',
		// Both cancellation flavours read the same to the user; the distinction
		// (cooperative vs immediate) is in the expanded args, not the row.
		'cancel_task.present': 'Stopping subagent',
		'cancel_task.past': 'Stopped subagent',
		'desktop_ping.present': 'Pinging desktop',
		'desktop_ping.past': 'Pinged desktop',
		'desktop_echo.present': 'Echoing to desktop',
		'desktop_echo.past': 'Echoed to desktop',
		'desktop_sleep.present': 'Waiting',
		'desktop_sleep.past': 'Waited',

		'tool_call.stopped': 'Stopped',

		'approval.execute.inline': '$ {command}',
		'approval.run_in_background.inline': '$ {command} &',
		'approval.write_file.inline': 'Write {path}',
		'approval.edit_file.inline': 'Edit {path}',
		'approval.read_file.inline': 'Read {path}',
		'approval.fetch.inline': 'Fetch {url}',
	},
	'zh-CN': {
		// 正在… / 已… pairs: Chinese has no tense inflection, so progress is
		// carried by the aspect marker. Terminology follows the app's zh-CN
		// tables (飞书, 思考中, 已处理) so the transcript never mixes registers.
		'read_file.present': '正在读取',
		'read_file.past': '已读取',
		'write_file.present': '正在写入',
		'write_file.past': '已写入',
		'edit_file.present': '正在编辑',
		'edit_file.past': '已编辑',
		'list_directory.present': '正在列出目录',
		'list_directory.past': '已列出目录',
		'glob.present': '正在查找文件',
		'glob.past': '已查找文件',
		'grep.present': '正在搜索代码',
		'grep.past': '已搜索代码',
		'execute.present': '正在运行命令',
		'execute.past': '已运行命令',
		'run_in_background.present': '正在启动后台命令',
		'run_in_background.past': '已启动后台命令',
		'read_output.present': '正在读取后台输出',
		'read_output.past': '已读取后台输出',
		'kill_shell.present': '正在停止后台命令',
		'kill_shell.past': '已停止后台命令',
		'list_shells.present': '正在列出后台命令',
		'list_shells.past': '已列出后台命令',
		'fetch.present': '正在获取',
		'fetch.past': '已获取',
		'web_search.present': '正在搜索网页',
		'web_search.past': '已搜索网页',
		'read_todos.present': '正在读取待办',
		'read_todos.past': '已读取待办',
		'write_todos.present': '正在更新待办',
		'write_todos.past': '已更新待办',
		'add_todo.present': '正在添加待办',
		'add_todo.past': '已添加待办',
		'update_todo_status.present': '正在更新待办',
		'update_todo_status.past': '已更新待办',
		'remove_todo.present': '正在移除待办',
		'remove_todo.past': '已移除待办',
		'read_memory.present': '正在读取记忆',
		'read_memory.past': '已读取记忆',
		'list_memory.present': '正在列出记忆',
		'list_memory.past': '已列出记忆',
		'read_memory_entry.present': '正在读取记忆条目',
		'read_memory_entry.past': '已读取记忆条目',
		'write_memory_entry.present': '正在写入记忆条目',
		'write_memory_entry.past': '已写入记忆条目',
		'append_memory.present': '正在追加记忆',
		'append_memory.past': '已追加记忆',
		'forget_memory_entry.present': '正在删除记忆条目',
		'forget_memory_entry.past': '已删除记忆条目',
		'read_active_plan.present': '正在读取计划',
		'read_active_plan.past': '已读取计划',
		'list_plans.present': '正在列出计划',
		'list_plans.past': '已列出计划',
		'write_plan.present': '正在编写计划',
		'write_plan.past': '已编写计划',
		'create_artifact.present': '正在创建作品',
		'create_artifact.past': '已创建作品',
		'list_artifacts.present': '正在列出作品',
		'list_artifacts.past': '已列出作品',
		'view_artifact.present': '正在查看作品',
		'view_artifact.past': '已查看作品',
		'rename_artifact.present': '正在重命名作品',
		'rename_artifact.past': '已重命名作品',
		'show_html.present': '正在展示',
		'show_html.past': '已展示',
		'edit_plan.present': '正在编辑计划',
		'edit_plan.past': '已编辑计划',
		'ask_user_question.present': '正在询问用户',
		'ask_user_question.past': '已询问用户',
		'task.present': '正在委派子代理',
		'task.past': '已委派子代理',
		'search_memory.present': '正在搜索记忆',
		'search_memory.past': '已搜索记忆',
		'search_transcript.present': '正在搜索对话',
		'search_transcript.past': '已搜索对话',
		'read_transcript.present': '正在阅读之前的对话',
		'read_transcript.past': '已阅读之前的对话',
		'list_skills.present': '正在列出技能',
		'list_skills.past': '已列出技能',
		'load_skill.present': '正在加载技能',
		'load_skill.past': '已加载技能',
		'read_skill_resource.present': '正在读取技能资源',
		'read_skill_resource.past': '已读取技能资源',
		'run_skill_script.present': '正在运行技能脚本',
		'run_skill_script.past': '已运行技能脚本',
		'current_time.present': '正在查看时间',
		'current_time.past': '已查看时间',
		'check_task.present': '正在检查子代理',
		'check_task.past': '已检查子代理',
		'answer_subagent.present': '正在回复子代理',
		'answer_subagent.past': '已回复子代理',
		'list_active_tasks.present': '正在列出子代理任务',
		'list_active_tasks.past': '已列出子代理任务',
		'wait_tasks.present': '正在等待子代理',
		'wait_tasks.past': '已等待子代理',
		'cancel_task.present': '正在停止子代理',
		'cancel_task.past': '已停止子代理',
		'desktop_ping.present': '正在检测桌面',
		'desktop_ping.past': '已检测桌面',
		'desktop_echo.present': '正在回显桌面消息',
		'desktop_echo.past': '已回显桌面消息',
		'desktop_sleep.present': '正在等待',
		'desktop_sleep.past': '已等待',
		'tool_call.stopped': '已停止',
		// Shell syntax and ISO timestamps are locale-independent.
		'approval.execute.inline': '$ {command}',
		'approval.run_in_background.inline': '$ {command} &',
		'approval.write_file.inline': '写入 {path}',
		'approval.edit_file.inline': '编辑 {path}',
		'approval.read_file.inline': '读取 {path}',
		'approval.fetch.inline': '获取 {url}',
	},
};

export const DEFAULT_TOOL_LABEL_LOCALE: ToolLabelLocale = 'en';

/**
 * Verbs for the `browser_*` family. One table instead of 23 matcher entries:
 * the desktop MCP surface is a single prefix. This table is also the
 * allow-list — an action absent from it falls back to the raw tool name, so a
 * third-party MCP tool that merely starts with `browser_` is never claimed.
 */
export const BROWSER_ACTION_WORDS: Record<
	ToolLabelLocale,
	Record<string, { present: string; past: string }>
> = {
	en: {
		navigate: { present: 'Opening', past: 'Opened' },
		navigate_back: { present: 'Going back', past: 'Went back' },
		navigate_forward: { present: 'Going forward', past: 'Went forward' },
		open_tab: { present: 'Opening tab', past: 'Opened tab' },
		select_tab: { present: 'Switching tab', past: 'Switched tab' },
		close_tab: { present: 'Closing tab', past: 'Closed tab' },
		list_tabs: { present: 'Listing tabs', past: 'Listed tabs' },
		click: { present: 'Clicking', past: 'Clicked' },
		type: { present: 'Typing', past: 'Typed' },
		press_key: { present: 'Pressing', past: 'Pressed' },
		scroll: { present: 'Scrolling', past: 'Scrolled' },
		fill_form: { present: 'Filling form', past: 'Filled form' },
		select_option: { present: 'Selecting option', past: 'Selected option' },
		handle_dialog: { present: 'Answering dialog', past: 'Answered dialog' },
		resize: { present: 'Resizing viewport', past: 'Resized viewport' },
		wait_for: { present: 'Waiting for', past: 'Waited for' },
		find: { present: 'Finding', past: 'Found' },
		query: { present: 'Querying', past: 'Queried' },
		snapshot: { present: 'Reading page', past: 'Read page' },
		inspect_element: { present: 'Inspecting element', past: 'Inspected element' },
		console_messages: { present: 'Reading console', past: 'Read console' },
		network_requests: { present: 'Reading network requests', past: 'Read network requests' },
		screenshot: { present: 'Capturing screenshot', past: 'Captured screenshot' },
	},
	'zh-CN': {
		navigate: { present: '正在打开', past: '已打开' },
		navigate_back: { present: '正在返回', past: '已返回' },
		navigate_forward: { present: '正在前进', past: '已前进' },
		open_tab: { present: '正在打开标签页', past: '已打开标签页' },
		select_tab: { present: '正在切换标签页', past: '已切换标签页' },
		close_tab: { present: '正在关闭标签页', past: '已关闭标签页' },
		list_tabs: { present: '正在列出标签页', past: '已列出标签页' },
		click: { present: '正在点击', past: '已点击' },
		type: { present: '正在输入', past: '已输入' },
		press_key: { present: '正在按键', past: '已按键' },
		scroll: { present: '正在滚动', past: '已滚动' },
		fill_form: { present: '正在填写表单', past: '已填写表单' },
		select_option: { present: '正在选择选项', past: '已选择选项' },
		handle_dialog: { present: '正在处理对话框', past: '已处理对话框' },
		resize: { present: '正在调整窗口大小', past: '已调整窗口大小' },
		wait_for: { present: '正在等待', past: '已等待' },
		find: { present: '正在查找', past: '已查找' },
		query: { present: '正在查询', past: '已查询' },
		snapshot: { present: '正在读取页面', past: '已读取页面' },
		inspect_element: { present: '正在检查元素', past: '已检查元素' },
		console_messages: { present: '正在读取控制台', past: '已读取控制台' },
		network_requests: { present: '正在读取网络请求', past: '已读取网络请求' },
		screenshot: { present: '正在截图', past: '已截图' },
	},
};
