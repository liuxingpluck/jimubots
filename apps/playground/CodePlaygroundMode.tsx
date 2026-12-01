/**
 * JimuBots 双形态学习系统：形态 B —— 三栏多文件代码实战 Playground（CodePlaygroundMode.tsx）。
 * - 左栏（240px 可折叠）：按章节列出 8 节实战课程、完成绿勾与持久化 localStorage 的总体掌握度进度条；
 * - 中栏（340px）：当前课程目标、核心原理清单、动手实验挑战与底部即时判题的「掌握度自测题」；
 * - 右栏（自适应）：多文件 Tab 源码编辑（含行号与 Tab 缩进）、交互参数注入表单、一键「▶ 试运行」
 *   以及底部双栏实时输出台（控制台日志 + watch(k, v) 结构化变量观察表）。
 */
import * as React from 'react';
import type {
  LessonParamSchema,
  PlaygroundLesson,
} from './PlaygroundData.ts';
import * as dataMod from './PlaygroundData.ts';
import type {
  SandboxExecuteResult,
  SandboxLogEntry,
  SandboxWatchEntry,
} from './SandboxRunner.ts';
import * as sandboxMod from './SandboxRunner.ts';

/** 掌握度进度持久化 localStorage 键名。 */
const MASTERY_STORAGE_KEY = 'jimubots.playground.mastery.v1';

/** 形态 B 组件入参。 */
export interface CodePlaygroundModeProps {
  readonly activeTheme: 'dark' | 'light'; /** 当前页面主题模式 */
}

/** 按章节聚合后的课程目录分组。 */
interface ChapterGroup {
  readonly chapter: string;                      /** 章节名称 */
  readonly lessons: readonly PlaygroundLesson[]; /** 该章节下的课程列表 */
}

/**
 * 从 localStorage 安全读取已掌握课程 ID 集合。
 * @returns 已掌握课程 ID 集合。
 */
function loadMasteredLessonIds(): readonly string[] {
  try {
    const rawText = window.localStorage.getItem(MASTERY_STORAGE_KEY);
    if (rawText === null || rawText.trim().length === 0) return [];

    const parsed: unknown = JSON.parse(rawText);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

/**
 * 将已掌握课程 ID 集合持久化到 localStorage。
 * @param masteredIds 已掌握课程 ID 列表。
 */
function saveMasteredLessonIds(masteredIds: readonly string[]): void {
  try {
    window.localStorage.setItem(MASTERY_STORAGE_KEY, JSON.stringify(masteredIds));
  } catch {
    //G 忽略隐私模式下 localStorage 写入受限错误。
  }
}

/**
 * 根据课程 ID 获取对应课程定义，找不到时回退第 1 节。
 * @param lessonId 目标课程 ID。
 * @returns 课程定义对象。
 */
function getLessonById(lessonId: string): PlaygroundLesson {
  for (const lesson of dataMod.PLAYGROUND_LESSONS) {
    if (lesson.id === lessonId) return lesson;
  }
  return dataMod.PLAYGROUND_LESSONS[0] as PlaygroundLesson;
}

/**
 * 构造单节课程默认的多文件源码映射表。
 * @param lesson 课程定义。
 * @returns 文件名 -> 初始源码映射。
 */
function createInitialFileMap(lesson: PlaygroundLesson): Record<string, string> {
  const fileMap: Record<string, string> = {};
  for (const sourceFile of lesson.files) {
    fileMap[sourceFile.name] = sourceFile.code;
  }
  return fileMap;
}

/**
 * 构造单节课程默认的参数表单值映射表。
 * @param lesson 课程定义。
 * @returns 参数键名 -> 默认值映射。
 */
function createInitialParamMap(
  lesson: PlaygroundLesson,
): Record<string, string | number | boolean> {
  const paramMap: Record<string, string | number | boolean> = {};
  for (const schema of lesson.paramsSchema) {
    paramMap[schema.key] = schema.defaultValue;
  }
  return paramMap;
}

/**
 * 按章节顺序将全部课程分组，供左栏树形目录渲染。
 * @param lessons 全部课程列表。
 * @returns 章节分组数组。
 */
function groupLessonsByChapter(lessons: readonly PlaygroundLesson[]): readonly ChapterGroup[] {
  const groups: ChapterGroup[] = [];
  const indexMap = new Map<string, PlaygroundLesson[]>();

  for (const lesson of lessons) {
    let bucket = indexMap.get(lesson.chapter);
    if (bucket === undefined) {
      bucket = [];
      indexMap.set(lesson.chapter, bucket);
      groups.push({ chapter: lesson.chapter, lessons: bucket });
    }
    bucket.push(lesson);
  }

  return groups;
}

/**
 * 生成代码编辑器左侧同步行号数组。
 * @param sourceCode 当前编辑文件源码文本。
 * @returns 行号数组（1..N）。
 */
function getLineNumbers(sourceCode: string): readonly number[] {
  const lineCount = Math.max(1, sourceCode.split('\n').length);
  const numbers: number[] = [];
  for (let lineIdx = 1; lineIdx <= lineCount; lineIdx += 1) {
    numbers.push(lineIdx);
  }
  return numbers;
}

/**
 * 获取当前课程文件列表中指定文件名的职责说明。
 * @param lesson 当前课程。
 * @param fileName 文件名。
 * @returns 文件职责说明文本。
 */
function getFileRoleText(lesson: PlaygroundLesson, fileName: string): string {
  for (const sourceFile of lesson.files) {
    if (sourceFile.name === fileName) return sourceFile.role;
  }
  return '可编辑模块';
}

/**
 * 渲染单个交互参数控件（文本输入 / 数字输入 / 下拉选择 / 布尔开关）。
 * @param renderInput 控件渲染入参。
 * @returns 参数控件 JSX 元素。
 */
function renderParamControl(renderInput: {
  readonly schema: LessonParamSchema;
  readonly value: string | number | boolean;
  readonly onChangeValue: (key: string, nextVal: string | number | boolean) => void;
}): React.JSX.Element {
  const { schema, value, onChangeValue } = renderInput;

  if (schema.type === 'boolean') {
    const checked = Boolean(value);
    let switchLabel = '关闭 (false)';
    if (checked) {
      switchLabel = '开启 (true)';
    }
    return (
      <label key={schema.key} className="pg-param-field is-toggle">
        <span className="pg-param-label">{schema.label}</span>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          className={getToggleClassName(checked)}
          onClick={() => onChangeValue(schema.key, !checked)}
        >
          <span className="pg-toggle-knob" />
          <span className="pg-toggle-text">{switchLabel}</span>
        </button>
      </label>
    );
  }

  if (schema.type === 'select') {
    const optionList = schema.options ?? [];
    return (
      <label key={schema.key} className="pg-param-field">
        <span className="pg-param-label">{schema.label}</span>
        <select
          className="pg-param-input"
          value={String(value)}
          onChange={(ev) => onChangeValue(schema.key, ev.target.value)}
        >
          {optionList.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      </label>
    );
  }

  if (schema.type === 'number') {
    return (
      <label key={schema.key} className="pg-param-field">
        <span className="pg-param-label">{schema.label}</span>
        <input
          type="number"
          className="pg-param-input"
          value={String(value)}
          title={schema.hint ?? schema.label}
          onChange={(ev) => onChangeValue(schema.key, Number(ev.target.value))}
        />
      </label>
    );
  }

  return (
    <label key={schema.key} className="pg-param-field">
      <span className="pg-param-label">{schema.label}</span>
      <input
        type="text"
        className="pg-param-input"
        value={String(value)}
        title={schema.hint ?? schema.label}
        onChange={(ev) => onChangeValue(schema.key, ev.target.value)}
      />
    </label>
  );
}

/**
 * 获取布尔开关按钮的 CSS 类名。
 * @param isChecked 当前是否开启。
 * @returns CSS 类名。
 */
function getToggleClassName(isChecked: boolean): string {
  if (isChecked) return 'pg-toggle-btn is-on';

  return 'pg-toggle-btn';
}

/**
 * 渲染单条控制台日志。
 * @param logEntry 捕获的日志项。
 * @returns 日志行 JSX。
 */
function renderSandboxLogRow(logEntry: SandboxLogEntry): React.JSX.Element {
  return (
    <div key={logEntry.id} className={`pg-log-line level-${logEntry.level}`}>
      <span className="pg-log-tag">{logEntry.level.toUpperCase()}</span>
      <pre className="pg-log-text">{logEntry.text}</pre>
    </div>
  );
}

/**
 * 渲染单条实时观察变量卡片（watch(k, v)）。
 * @param watchEntry 观察变量记录。
 * @returns 变量卡片 JSX。
 */
function renderWatchEntryCard(watchEntry: SandboxWatchEntry): React.JSX.Element {
  return (
    <div key={watchEntry.name} className="pg-watch-card">
      <div className="pg-watch-head">
        <code className="pg-watch-name">{watchEntry.name}</code>
        <div className="pg-watch-badges">
          <span className="pg-watch-type">{watchEntry.valueType}</span>
          {watchEntry.updateCount > 1 && (
            <span className="pg-watch-count">×{watchEntry.updateCount}</span>
          )}
        </div>
      </div>
      <pre className="pg-watch-json">{watchEntry.formatted}</pre>
    </div>
  );
}

/**
 * 形态 B 主组件：三栏多文件代码实战 Playground。
 * @param props 组件属性。
 * @returns 形态 B 完整三栏工作区视图。
 */
export function CodePlaygroundMode(props: CodePlaygroundModeProps): React.JSX.Element {
  const firstLesson = dataMod.PLAYGROUND_LESSONS[0] as PlaygroundLesson;
  const [activeLessonId, setActiveLessonId] = React.useState<string>(firstLesson.id);
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState<boolean>(false);
  const [masteredIds, setMasteredIds] = React.useState<readonly string[]>(() =>
    loadMasteredLessonIds(),
  );

  //M 按课程 ID 缓存用户编辑过的源码与参数值，切换课程后再切回来不丢修改！
  const [lessonFilesStore, setLessonFilesStore] = React.useState<
    Record<string, Record<string, string>>
  >(() => ({
    [firstLesson.id]: createInitialFileMap(firstLesson),
  }));
  const [lessonParamsStore, setLessonParamsStore] = React.useState<
    Record<string, Record<string, string | number | boolean>>
  >(() => ({
    [firstLesson.id]: createInitialParamMap(firstLesson),
  }));
  const [activeFileName, setActiveFileName] = React.useState<string>(firstLesson.entryFile);
  const [quizChoiceMap, setQuizChoiceMap] = React.useState<Record<string, number>>({});
  const [runResult, setRunResult] = React.useState<SandboxExecuteResult>(() =>
    sandboxMod.executePlaygroundSandbox({
      files: createInitialFileMap(firstLesson),
      entryFile: firstLesson.entryFile,
      runtimeParams: createInitialParamMap(firstLesson),
    }),
  );

  const gutterRef = React.useRef<HTMLDivElement | null>(null);
  const activeLesson = getLessonById(activeLessonId);
  const activeFiles = lessonFilesStore[activeLesson.id] ?? createInitialFileMap(activeLesson);
  const activeParams = lessonParamsStore[activeLesson.id] ?? createInitialParamMap(activeLesson);
  const currentCode = activeFiles[activeFileName] ?? activeFiles[activeLesson.entryFile] ?? '';
  const chapterGroups = React.useMemo(
    () => groupLessonsByChapter(dataMod.PLAYGROUND_LESSONS),
    [],
  );

  //M 切换到指定课程并立即用其源码与参数跑一遍，保证右侧输出台始终鲜活。
  const handleSelectLesson = (nextLessonId: string): void => {
    const nextLesson = getLessonById(nextLessonId);
    const nextFiles = lessonFilesStore[nextLesson.id] ?? createInitialFileMap(nextLesson);
    const nextParams = lessonParamsStore[nextLesson.id] ?? createInitialParamMap(nextLesson);

    if (lessonFilesStore[nextLesson.id] === undefined) {
      setLessonFilesStore((prevStore) => ({ ...prevStore, [nextLesson.id]: nextFiles }));
    }
    if (lessonParamsStore[nextLesson.id] === undefined) {
      setLessonParamsStore((prevStore) => ({ ...prevStore, [nextLesson.id]: nextParams }));
    }

    setActiveLessonId(nextLesson.id);
    setActiveFileName(nextLesson.entryFile);
    setRunResult(
      sandboxMod.executePlaygroundSandbox({
        files: nextFiles,
        entryFile: nextLesson.entryFile,
        runtimeParams: nextParams,
      }),
    );
  };

  //M 运行当前课程多文件沙箱。
  const handleRunSandbox = (
    overrideFiles?: Readonly<Record<string, string>>,
    overrideParams?: Readonly<Record<string, string | number | boolean>>,
  ): void => {
    const filesToRun = overrideFiles ?? activeFiles;
    const paramsToRun = overrideParams ?? activeParams;
    const nextResult = sandboxMod.executePlaygroundSandbox({
      files: filesToRun,
      entryFile: activeLesson.entryFile,
      runtimeParams: paramsToRun,
    });
    setRunResult(nextResult);
  };

  //M 编辑当前 Tab 文件源码。
  const handleCodeChange = (nextSource: string): void => {
    const updatedFiles: Record<string, string> = {
      ...activeFiles,
      [activeFileName]: nextSource,
    };
    setLessonFilesStore((prevStore) => ({
      ...prevStore,
      [activeLesson.id]: updatedFiles,
    }));
  };

  //M 修改交互参数并即时重跑，给用户秒级反馈体验。
  const handleParamChange = (
    paramKey: string,
    nextVal: string | number | boolean,
  ): void => {
    const updatedParams: Record<string, string | number | boolean> = {
      ...activeParams,
      [paramKey]: nextVal,
    };
    setLessonParamsStore((prevStore) => ({
      ...prevStore,
      [activeLesson.id]: updatedParams,
    }));
    handleRunSandbox(activeFiles, updatedParams);
  };

  //M 重置本节全部文件与参数到初始干净状态并重跑。
  const handleResetLesson = (): void => {
    const freshFiles = createInitialFileMap(activeLesson);
    const freshParams = createInitialParamMap(activeLesson);
    setLessonFilesStore((prevStore) => ({
      ...prevStore,
      [activeLesson.id]: freshFiles,
    }));
    setLessonParamsStore((prevStore) => ({
      ...prevStore,
      [activeLesson.id]: freshParams,
    }));
    handleRunSandbox(freshFiles, freshParams);
  };

  //M 提交自测选择题选项，答对自动点亮本节掌握度并持久化。
  const handleSelectQuizOption = (optionIdx: number): void => {
    setQuizChoiceMap((prevMap) => ({
      ...prevMap,
      [activeLesson.id]: optionIdx,
    }));

    if (optionIdx !== activeLesson.quiz.correctIndex) return;
    if (masteredIds.includes(activeLesson.id)) return;

    const nextMastered = [...masteredIds, activeLesson.id];
    setMasteredIds(nextMastered);
    saveMasteredLessonIds(nextMastered);
  };

  //M 编辑器快捷键支持：Tab 插入两空格，Ctrl/Cmd+Enter 立即试运行。
  const handleEditorKeyDown = (ev: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      handleRunSandbox();
      return;
    }

    if (ev.key !== 'Tab') return;

    ev.preventDefault();
    const targetEl = ev.currentTarget;
    const selStart = targetEl.selectionStart;
    const selEnd = targetEl.selectionEnd;
    const nextText = `${currentCode.slice(0, selStart)}  ${currentCode.slice(selEnd)}`;
    handleCodeChange(nextText);

    window.requestAnimationFrame(() => {
      targetEl.selectionStart = selStart + 2;
      targetEl.selectionEnd = selStart + 2;
    });
  };

  const masteredCount = masteredIds.length;
  const totalLessonCount = dataMod.PLAYGROUND_LESSONS.length;
  const masteryPercent = Math.round((masteredCount / Math.max(1, totalLessonCount)) * 100);
  const selectedQuizIdx = quizChoiceMap[activeLesson.id];
  const hasAnsweredQuiz = selectedQuizIdx !== undefined;
  const isQuizCorrect = selectedQuizIdx === activeLesson.quiz.correctIndex;
  const isCurrentMastered = masteredIds.includes(activeLesson.id);
  const lineNumbers = getLineNumbers(currentCode);

  let sidebarClass = 'pg-code-sidebar';
  if (sidebarCollapsed) {
    sidebarClass = 'pg-code-sidebar is-collapsed';
  }

  let runStatusClass = 'pg-run-status is-ok';
  let runStatusText = `运行成功 · ${runResult.durationMs}ms`;
  if (!runResult.ok) {
    runStatusClass = 'pg-run-status is-error';
    runStatusText = `运行出错 · ${runResult.durationMs}ms`;
  }

  return (
    <div className={`pg-code-layout theme-${props.activeTheme}`}>
      {/* 左栏：可折叠课程目录与总体掌握度 */}
      <aside className={sidebarClass} aria-label="实战课程目录">
        <div className="pg-sidebar-top">
          {!sidebarCollapsed && <span className="pg-sidebar-title">实战课程目录</span>}
          <button
            type="button"
            className="pg-collapse-btn"
            title={getCollapseTitle(sidebarCollapsed)}
            onClick={() => setSidebarCollapsed((prevVal) => !prevVal)}
          >
            {getCollapseGlyph(sidebarCollapsed)}
          </button>
        </div>

        {!sidebarCollapsed && (
          <>
            <div className="pg-mastery-box">
              <div className="pg-mastery-row">
                <span>总体掌握度</span>
                <strong>
                  {masteredCount} / {totalLessonCount} ({masteryPercent}%)
                </strong>
              </div>
              <div className="pg-mastery-track">
                <div className="pg-mastery-fill" style={{ width: `${masteryPercent}%` }} />
              </div>
            </div>

            <nav className="pg-lesson-tree">
              {chapterGroups.map((group) => (
                <div key={group.chapter} className="pg-chapter-group">
                  <div className="pg-chapter-label">{group.chapter}</div>
                  {group.lessons.map((lessonItem) => {
                    const isActive = lessonItem.id === activeLesson.id;
                    const isDone = masteredIds.includes(lessonItem.id);
                    let itemClass = 'pg-lesson-item';
                    if (isActive) {
                      itemClass = 'pg-lesson-item is-active';
                    }
                    return (
                      <button
                        key={lessonItem.id}
                        type="button"
                        className={itemClass}
                        onClick={() => handleSelectLesson(lessonItem.id)}
                      >
                        <span className={getLessonCheckClass(isDone)}>
                          {getLessonCheckMark(isDone, lessonItem.order)}
                        </span>
                        <span className="pg-lesson-item-title">{lessonItem.title}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
          </>
        )}
      </aside>

      {/* 中栏：教程精讲 + 动手挑战 + 掌握度自测题 */}
      <section className="pg-code-tutorial" aria-label="课程讲解与自测">
        <div className="pg-tutorial-head">
          <div className="pg-tutorial-meta">
            <span className="pg-chapter-pill">{activeLesson.chapter}</span>
            {isCurrentMastered && <span className="pg-mastered-pill">✓ 已掌握</span>}
          </div>
          <h2 className="pg-tutorial-title">{activeLesson.title}</h2>
          <p className="pg-tutorial-sub">{activeLesson.subtitle}</p>
        </div>

        <div className="pg-tutorial-body">
          <div className="pg-tutorial-section">
            <h3>🎯 本节目标</h3>
            <p>{activeLesson.goal}</p>
          </div>

          <div className="pg-tutorial-section">
            <h3>🧩 核心原理拆解</h3>
            <ul className="pg-keypoint-list">
              {activeLesson.keyPoints.map((pointText) => (
                <li key={pointText}>{pointText}</li>
              ))}
            </ul>
          </div>

          <div className="pg-challenge-box">
            <div className="pg-challenge-title">🧪 动手实验挑战</div>
            <p>{activeLesson.challenge}</p>
          </div>

          {/* 底部交互式掌握度自测题 */}
          <div className="pg-quiz-card">
            <div className="pg-quiz-head">
              <span className="pg-quiz-tag">掌握度自测题</span>
              <span className="pg-quiz-hint">答对自动点亮本节进度</span>
            </div>
            <p className="pg-quiz-question">{activeLesson.quiz.question}</p>
            <div className="pg-quiz-options">
              {activeLesson.quiz.options.map((optText, optIdx) => {
                const optClass = getQuizOptionClass({
                  optIdx,
                  selectedIdx: selectedQuizIdx,
                  correctIdx: activeLesson.quiz.correctIndex,
                });
                const letter = String.fromCharCode(65 + optIdx);
                return (
                  <button
                    key={optText}
                    type="button"
                    className={optClass}
                    onClick={() => handleSelectQuizOption(optIdx)}
                  >
                    <span className="pg-quiz-letter">{letter}</span>
                    <span className="pg-quiz-opt-text">{optText}</span>
                  </button>
                );
              })}
            </div>

            {hasAnsweredQuiz && (
              <div className={getQuizFeedbackClass(isQuizCorrect)}>
                <strong>{getQuizFeedbackHeading(isQuizCorrect)}</strong>
                <p>{activeLesson.quiz.explanation}</p>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 右栏：多文件编辑器 + 参数注入面板 + 双栏实时输出台 */}
      <section className="pg-code-workspace" aria-label="多文件代码编辑与实时沙箱">
        {/* 多文件 Tab 栏 + 重置 / 试运行操作 */}
        <div className="pg-editor-bar">
          <div className="pg-file-tabs" role="tablist" aria-label="本节关联源码文件">
            {activeLesson.files.map((fileDef) => {
              let tabClass = 'pg-file-tab';
              if (fileDef.name === activeFileName) {
                tabClass = 'pg-file-tab is-active';
              }
              return (
                <button
                  key={fileDef.name}
                  type="button"
                  role="tab"
                  aria-selected={fileDef.name === activeFileName}
                  title={fileDef.role}
                  className={tabClass}
                  onClick={() => setActiveFileName(fileDef.name)}
                >
                  <span className="pg-file-dot" />
                  <span>{fileDef.name}</span>
                </button>
              );
            })}
          </div>

          <div className="pg-editor-actions">
            <span className="pg-file-role-hint">
              {getFileRoleText(activeLesson, activeFileName)}
            </span>
            <button
              type="button"
              className="pg-btn pg-btn-ghost"
              onClick={handleResetLesson}
            >
              ↺ 重置本节代码
            </button>
            <button
              type="button"
              className="pg-btn pg-btn-run"
              title="运行多文件沙箱（Ctrl/Cmd + Enter）"
              onClick={() => handleRunSandbox()}
            >
              ▶ 试运行
            </button>
          </div>
        </div>

        {/* 代码编辑主区（同步行号槽 + 等宽代码框） */}
        <div className="pg-editor-body">
          <div ref={gutterRef} className="pg-line-gutter" aria-hidden="true">
            {lineNumbers.map((lineNo) => (
              <div key={lineNo} className="pg-line-num">
                {lineNo}
              </div>
            ))}
          </div>
          <textarea
            className="pg-code-textarea"
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            value={currentCode}
            aria-label={`编辑 ${activeFileName}`}
            onChange={(ev) => handleCodeChange(ev.target.value)}
            onKeyDown={handleEditorKeyDown}
            onScroll={(ev) => {
              if (gutterRef.current !== null) {
                gutterRef.current.scrollTop = ev.currentTarget.scrollTop;
              }
            }}
          />
        </div>

        {/* 交互参数注入面板 */}
        <div className="pg-params-bar" aria-label="交互式运行参数面板">
          <div className="pg-params-head">
            <span className="pg-params-title">🎛 交互参数注入（改参数即刻注入 params 重跑）</span>
          </div>
          <div className="pg-params-grid">
            {activeLesson.paramsSchema.map((schemaItem) =>
              renderParamControl({
                schema: schemaItem,
                value: activeParams[schemaItem.key] ?? schemaItem.defaultValue,
                onChangeValue: handleParamChange,
              }),
            )}
          </div>
        </div>

        {/* 底部双栏实时输出台：左控制台日志 + 右 watch(k, v) 观察表 */}
        <div className="pg-output-dock">
          <div className="pg-output-pane pg-console-pane">
            <div className="pg-output-head">
              <span>📟 控制台日志 (console)</span>
              <span className={runStatusClass}>{runStatusText}</span>
            </div>
            <div className="pg-output-scroll">
              {runResult.logs.length === 0 && (
                <div className="pg-output-empty">本次运行无控制台输出。</div>
              )}
              {runResult.logs.map((entry) => renderSandboxLogRow(entry))}
            </div>
          </div>

          <div className="pg-output-pane pg-watch-pane">
            <div className="pg-output-head">
              <span>🔬 实时变量观察表 (watch)</span>
              <span className="pg-watch-total">{runResult.watches.length} 项变量</span>
            </div>
            <div className="pg-output-scroll">
              {runResult.watches.length === 0 && (
                <div className="pg-output-empty">
                  在代码中调用 watch(&apos;变量名&apos;, 值) 即可实时透视结构化数据。
                </div>
              )}
              {runResult.watches.map((entry) => renderWatchEntryCard(entry))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * 获取目录折叠按钮提示文案。
 * @param isCollapsed 是否已折叠。
 * @returns 提示文案。
 */
function getCollapseTitle(isCollapsed: boolean): string {
  if (isCollapsed) return '展开课程目录';

  return '折叠课程目录';
}

/**
 * 获取目录折叠按钮图标字符。
 * @param isCollapsed 是否已折叠。
 * @returns 图标字符。
 */
function getCollapseGlyph(isCollapsed: boolean): string {
  if (isCollapsed) return '»';

  return '«';
}

/**
 * 获取课程列表前导圆点样式类。
 * @param isDone 是否已掌握。
 * @returns CSS 类名。
 */
function getLessonCheckClass(isDone: boolean): string {
  if (isDone) return 'pg-lesson-badge is-done';

  return 'pg-lesson-badge';
}

/**
 * 获取课程列表前导符号（已掌握显示绿勾，未掌握显示序号）。
 * @param isDone 是否已掌握。
 * @param orderNum 课程序号。
 * @returns 展示符号。
 */
function getLessonCheckMark(isDone: boolean, orderNum: number): string {
  if (isDone) return '✓';

  return String(orderNum);
}

/**
 * 计算自测题选项按钮样式类。
 * @param input 选项索引、当前选择索引与正确答案索引。
 * @returns CSS 类名。
 */
function getQuizOptionClass(input: {
  readonly optIdx: number;
  readonly selectedIdx: number | undefined;
  readonly correctIdx: number;
}): string {
  if (input.selectedIdx === undefined) return 'pg-quiz-option';
  if (input.optIdx === input.correctIdx) return 'pg-quiz-option is-correct';
  if (input.optIdx === input.selectedIdx) return 'pg-quiz-option is-wrong';

  return 'pg-quiz-option is-muted';
}

/**
 * 获取自测题解析反馈框样式类。
 * @param isCorrect 是否回答正确。
 * @returns CSS 类名。
 */
function getQuizFeedbackClass(isCorrect: boolean): string {
  if (isCorrect) return 'pg-quiz-feedback is-correct';

  return 'pg-quiz-feedback is-wrong';
}

/**
 * 获取自测题解析反馈标题。
 * @param isCorrect 是否回答正确。
 * @returns 反馈标题文案。
 */
function getQuizFeedbackHeading(isCorrect: boolean): string {
  if (isCorrect) return '✅ 回答正确！已自动点亮本节掌握度：';

  return '❌ 再想一想（已为你展示正确答案解析）：';
}
