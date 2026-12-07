# ADR 0010: Domain-oriented sidecar layout

状态：已接受

日期：2026-12-07

## 背景

传统后端常以 `routes/`、`services/`、`models/` 横向分层。这种结构在单个微服务中仍然清晰，因为
一个服务的全部代码只围绕一组相关能力；但 `agent2live` 是一个同时承载角色、提示词、立绘、
Live2D、Provider、Agent、Skill 和平台任务的模块化单体。继续把所有领域的 route 和 service
堆在仓库级目录中，会让一次功能修改分散到多个互相远离的文件夹。

当前已经出现以下信号：

- `apps/server/src/services/` 与 `apps/server/src/routes/` 分别平铺大量不同领域的文件。
- `packages/contracts/src/` 将所有协议平铺在同一个目录。
- `apps/server/tests/` 平铺了完整链路测试，无法从路径判断测试属于哪个领域。
- 最近一次 Agent 重构已经将定义和工具放回 `artwork/`、`live2d/` 等领域目录，方向正确，
  但其余代码仍按仓库级技术层组织。

## 决策

仓库顶层边界保持 `apps/`、`packages/`、`docs/`、`scripts/`、`e2e/` 和 `spikes/`。不拆分新的
微服务，也不为每个领域创建独立 npm package。

Sidecar 内部采用以下分层：

```text
apps/server/src/
  index.ts
  app/
  platform/
  application/
  domains/
    character/
    prompt/
    artwork/
    provider/
    live2d/
```

### 各层职责

- `app/`：进程启动、Fastify 装配、鉴权、错误边界、配置、endpoint 文件和依赖注入组合根。
- `platform/`：数据库、事件、HTTP、Job、审计、Blob、资产、时钟等基础设施。
- `application/`：跨领域 Agent、MCP、Sandbox、Skill 和工具编排；这里可以依赖多个领域的公共入口。
- `domains/`：业务状态、规则、用例和 HTTP 入口。每个领域拥有自己的 `routes/`、`services/`、
  Agent 定义和同目录单测。

领域内部仍可按技术职责分层，例如：

```text
domains/live2d/
  routes/
  services/
  preparation/
  layers/
  rig/
  index.ts
```

这里的 `routes/` 和 `services/` 只服务于一个领域，不再作为整个仓库的横向桶。

### 依赖方向

```text
app
  -> application
  -> domains
  -> platform

application -> domains -> platform
```

领域之间只允许通过目标领域的 `index.ts` 公共入口导入。允许的基础依赖方向为：

```text
provider -> platform
character -> platform
prompt -> character, provider, platform
artwork -> prompt, character, provider, platform
live2d -> artwork, prompt, character, provider, platform
application -> all domains, platform
```

跨领域用例归最能拥有其结果的一侧，或者上移到 `application/`；不得为了绕开依赖规则建立
`shared/`、`common/`、`utils/` 等无业务归属的杂物目录。

### 公共入口

每个领域通过 `index.ts` 暴露其他领域和组合根需要的稳定符号。`index.ts` 只做再导出，不执行
注册、请求、数据库访问或其他运行时副作用。

跨领域导入必须指向：

```text
domains/<target>/index.ts
```

不得深层导入另一个领域的 `routes/`、`services/` 或内部适配器。领域内部文件使用相对导入。

### 测试归属

- 只验证单个文件或模块行为的测试与源码同目录。
- 跨 HTTP、SQLite、Worker 或多个领域的集成测试放在
  `apps/server/tests/integration/<domain>/`。
- 测试辅助代码放在 `apps/server/tests/helpers/`。
- `apps/server/tests/` 根目录不再直接放 `*.test.ts`。

### 协议目录

`packages/contracts/src/` 使用与领域一致的目录：

```text
agent/
character/
live2d/
prompt/
provider/
system/
```

`package.json#exports` 继续保持现有公共子路径不变，调用方不需要因为内部文件移动而改变
`@agent2live/contracts/...` 导入。

### 平铺阈值

- 同一目录少于 8 个同职责文件时可以平铺。
- 一个目录出现两种以上职责，或同层业务文件达到 10 个左右时，应按职责建立子目录。
- 目录名称表达业务能力或稳定技术边界，不按文件后缀建立 `types/`、`helpers/` 等空壳层。
- 本次迁移只调整职责和位置，不拆分 `harness.ts`、`store.ts`、`PreparationView.tsx` 等大文件。

## 备选方案

### 保留仓库级 routes/services

对单服务仓库足够简单，但当前仓库同时承担多个业务领域，代码仍会按技术后缀扩散。只在
`routes/`、`services/` 下增加领域子目录也只能部分改善，因为一个领域的端点和业务仍彼此远离。

### 拆成多个 package 或微服务

边界最硬，但会引入跨包构建、版本、运行时序列化和部署成本。当前仍是单机 sidecar，模块化单体
能够提供足够边界，拆包没有匹配的业务收益。

### 一次性按 DDD 重写

会把目录迁移、行为重构和大型文件拆分混在一次高风险变更中。本决策只先稳定物理边界和依赖
方向，后续再对确有需要的大文件做独立重构。

## 后果

- 一次功能修改通常集中在单个领域目录内。
- `routes/`、`services/` 从仓库级概念变成领域内概念。
- 组合根需要显式引用各领域公共入口，跨领域耦合更容易被发现。
- 首次迁移会移动大量文件并更新导入路径，但不应改变 HTTP、数据库或 Agent 行为。
- 迁移必须分领域提交，并在完成态加入结构检查和跨领域导入检查，防止再次回退为平铺结构。
