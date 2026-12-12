# 自动补全规避说明

本项目运行在 Tauri WebView 中，底层浏览器内核可能会对“账号 + 密码”表单触发自动补全或密码管理器。`autocomplete="off"` 不能保证被 Chromium 完全遵守，因此新增连接表单或敏感输入时应同时使用以下约定。

## 约定

1. 在 `Form` 上设置 `autoComplete="off"`。
2. 在每个输入控件上显式设置 `autoComplete="off"`。
3. 密码输入使用 `autoComplete="new-password"`，不要使用 `current-password`。
4. 表单字段名和 DOM `name` 避免使用 `username`、`password`、`user`、`login` 等容易被识别的名称。
5. 前端内部字段可使用规避名称，例如 `sshUser`、`sshSecret`，提交给后端前再映射为后端需要的结构。

## 示例

```tsx
<Form autoComplete="off">
  <Form.Item name="sshUser">
    <Input name="ssh-login-identity" autoComplete="off" />
  </Form.Item>

  <Form.Item name="sshSecret">
    <Input.Password name="ssh-login-secret" autoComplete="new-password" />
  </Form.Item>
</Form>
```

## 注意

这些做法是规避策略，不是浏览器级全局关闭。WebView/Chromium 没有稳定的前端开关可以彻底禁用所有自动补全行为。
