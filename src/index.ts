import { Component } from "@prismshadow/penguin-core/plugin";
import type { Plugin } from "@prismshadow/penguin-core/plugin";

/**
 * Everything this plugin carries, declared for the plugin library (RFC-0003 v2.0.1).
 * Data only: the class has no body and the package has no root runtime entry;
 * `npm run build` compiles this static literal into `ifaces.json`.
 */
@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "meta-harness-rsi-toolkit.card",
        title: "Meta-Harness RSI Toolkit",
        titleZh: "Meta-Harness 自进化工具包",
        descriptionZh:
          "Meta-Harness RSI 工具包：完整复现《Meta-Harness: End-to-End Optimization of Model Harnesses》（Lee 等，2026，https://arxiv.org/abs/2603.28052）——采用 Organizer / Optimizer / Target 三智能体隔离架构，支持 State 多组件包与 Source 代码空间双模式演化；内置文件系统经验库查询/归因 CLI、运行时 pre_tool_use 防泄漏与表 8 遥测 Hook，以及交互式 Evolution Explorer 可视化工作台，围绕任意冻结底座模型自动发现更优的上下文索引、检索、呈现与执行 Harness。",
        shortDescription:
          "Meta-Harness RSI Toolkit: code-space harness optimization with uncompacted Trace filesystem, CLI, anti-leakage hook, and Pareto Explorer.",
        shortDescriptionZh:
          "Meta-Harness RSI 工具包：基于未压缩轨迹文件系统、归因 CLI、防泄漏 Hook 与 Pareto 可视化工作台的代码空间 Harness 自动演化。",
        category: "rsi",
        preinstall: false,
        icon: "icon.svg",
        quickStart: {
          prompt:
            "Use the `meta-harness-rsi-toolkit` Skill to run Meta-Harness on an agent and a published Benchmark of this Project (or on the built-in `meta-harness-context-bench` demo task in `references/demo-task.md`). Report the baseline vs. evolved scores, context-token Pareto frontier, causal diff, and Proposer filesystem access stats.",
          promptZh:
            "使用 `meta-harness-rsi-toolkit` 技能在本 Project 的智能体与已发布 Benchmark 上（或使用内置的 `meta-harness-context-bench` 演示基准）运行 Meta-Harness，并汇报基线与演化后得分、上下文 Token Pareto 前沿、因果 Diff 及 Proposer 文件系统访问统计。",
          skills: ["meta-harness-rsi-toolkit"],
        },
        references: [
          "https://arxiv.org/abs/2603.28052",
          "https://yoonholee.com/meta-harness/",
          "https://github.com/stanford-iris-lab/meta-harness",
        ],
      },
    ],
    "PluginLibraryModule.skills": [
      {
        id: "meta-harness-rsi-toolkit.skill.meta-harness-rsi-toolkit",
        name: "meta-harness-rsi-toolkit",
        path: "skills/meta-harness-rsi-toolkit",
      },
    ],
    "PluginLibraryModule.hooks": [
      {
        id: "meta-harness-rsi-toolkit.hooks",
        version: "2026.12.05.1",
        path: "hooks",
        pre_tool_use: [{ command: "guard.mjs", timeout: 5 }],
      },
    ],
    "PluginLibraryModule.workbenches": [
      {
        id: "meta-harness-rsi-toolkit.workbench.meta-harness-explorer",
        name: "meta-harness-explorer",
        path: "workbenches/meta-harness-explorer",
      },
    ],
  },
})
export class MetaHarnessRsiToolkitPlugin {}

export default { modules: [MetaHarnessRsiToolkitPlugin] } satisfies Plugin;
