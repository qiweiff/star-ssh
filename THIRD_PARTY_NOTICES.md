# 第三方软件声明

StarSSH 自有代码采用 [Apache-2.0](LICENSE)。第三方代码、图标和字体保留各自的版权和许可证。

## 桌面客户端与远端程序

- 前端包括 React、Ant Design、Monaco Editor、xterm.js、Shiki、Lucide 和 vscode-icons 等。版本与来源见 [package-lock.json](package-lock.json)。
- 桌面端使用 Tauri、russh、russh-sftp、rustls、ring、opaque-ke 等。版本与校验值见 [Cargo.lock](src-tauri/Cargo.lock)。可从 `https://crates.io/crates/<名称>/<版本>` 获取对应 crate 的源码，包括 MPL-2.0 组件。
- Linux helper 使用 Go 标准库、[golang.org/x/crypto](https://pkg.go.dev/golang.org/x/crypto) 和 [libdns](https://github.com/libdns) 的阿里云、腾讯云、华为云 DNS 组件，见 [helper/go.mod](helper/go.mod)。
- 可选的同步后端单独构建，依赖见 [backend/go.mod](backend/go.mod) 和 [backend/go.sum](backend/go.sum)。Linux 压缩包和发布镜像的 `/app` 目录均附有 `LICENSE` 和 Go 组件声明 `dependencies.txt`。桌面安装包不包含该服务。

## Nginx 官方软件包

用户可选择从 [nginx.org](https://nginx.org/en/linux_packages.html) 下载适配服务器的官方包。helper 中的验签公钥来自 [nginx_signing.key](https://nginx.org/keys/nginx_signing.key) 和 [nginx_signing.rsa.pub](https://nginx.org/keys/nginx_signing.rsa.pub)。更新这些文件时请对照官方公布的指纹核验。

## 随附的 Nginx

[构建配方](scripts/nginx/Dockerfile) 和 [源码清单](scripts/nginx/sources.txt) 记录了组件来源、版本和校验值。

| 组件 | 许可证 |
| --- | --- |
| Nginx、njs、ngx_devel_kit | 各组件的 BSD 风格许可证 |
| nginx-auth-jwt、nxe-json、nxe-jwx、nginx-keyval | MIT |
| echo-nginx-module、headers-more-nginx-module、set-misc-nginx-module | 各模块的 BSD 风格许可证 |
| OpenSSL 3 | [Apache-2.0](LICENSE)，版权归 OpenSSL Project Authors 所有 |
| PCRE、zlib、Jansson、musl libc | 分别采用 BSD 风格、zlib、MIT 及相应上游条款 |

[上游声明原文](licenses/upstream.txt) 包含以上组件和部分桌面依赖的授权文本。升级组件时请对照对应源码包更新声明。

## 再分发

正式构建会在 `licenses/dependencies.txt` 中汇总已安装的前端运行依赖、目标平台 Cargo 依赖和 helper 所用 Go 组件的声明。清单可能包含仅在编译时使用的工具。请在分发前核查实际打包的依赖、附带文件和源码提供要求，并随安装包保留 `LICENSE`、本文件和 `licenses/`。单独分发后端时请按其依赖另行核查。
