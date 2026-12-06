/**
 * 积木 AI 独立手机端公网 Bearer 访问令牌鉴权门禁组件：
 * 1. 启动自动探测 /api/auth/me，本机回环或已持有效令牌直接放行进入工作台；
 * 2. 公网 FRPC 访问未鉴权或令牌失效时展示手机端登录卡片（支持「记住登录」存 localStorage）；
 * 3. 输入变更时自动清除旧错误提示，401 自动退回本门禁；
 * 4. 挂载方：web-mobile/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as uiStoreMod from '../stores/UiStore.ts';

/** 手机端公网令牌鉴权门禁属性契约。 */
export interface MobileAuthGateProps {
  /** 登录校验通过后触发全量首屏数据初始化回调。 */
  readonly onAuthenticated: () => void;
}

/**
 * 渲染手机端启动鉴权加载页与公网 Bearer 令牌登录门禁卡片。
 * 挂载方：web-mobile/App.tsx。
 * @param props 鉴权通过回调。
 * @returns 登录门禁 JSX 元素。
 */
export function MobileAuthGate(props: MobileAuthGateProps): react.JSX.Element {
  const [tokenInput, setTokenInput] = react.useState<string>('');
  const [rememberLogin, setRememberLogin] = react.useState<boolean>(true);

  const authState = uiStoreMod.useUiStore((state) => state.authState);
  const authSubmitting = uiStoreMod.useUiStore((state) => state.authSubmitting);
  const authError = uiStoreMod.useUiStore((state) => state.authError);
  const clearAuthError = uiStoreMod.useUiStore((state) => state.clearAuthError);
  const loginWithToken = uiStoreMod.useUiStore((state) => state.loginWithToken);

  const handleSubmit = async (ev: react.FormEvent): Promise<void> => {
    ev.preventDefault();
    const ok = await loginWithToken({
      token: tokenInput,
      remember: rememberLogin,
    });
    if (ok) {
      setTokenInput('');
      props.onAuthenticated();
    }
  };

  if (authState === 'checking') {
    return (
      <main className="jb-m-auth-shell" aria-label="正在验证访问权限">
        <div className="jb-m-auth-card jb-m-auth-card--checking">
          <div className="jb-m-auth-card__logo">
            <antdIcons.RobotOutlined />
          </div>
          <h1 className="jb-m-auth-card__title">积木 AI</h1>
          <div className="jb-m-auth-card__checking-row">
            <antd.Spin size="small" />
            <span>正在校验安全访问权限…</span>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="jb-m-auth-shell" aria-label="公网安全令牌登录">
      <section className="jb-m-auth-card">
        <div className="jb-m-auth-card__logo">
          <antdIcons.SafetyCertificateOutlined />
        </div>
        <h1 className="jb-m-auth-card__title">积木 AI 移动工作台</h1>
        <p className="jb-m-auth-card__subtitle">
          当前通过公网或远端通道访问，请输入服务端访问令牌（`server.token`）完成身份验证。
        </p>

        {authError.length > 0 && (
          <antd.Alert
            type="error"
            showIcon
            message={authError}
            className="jb-m-auth-card__alert"
          />
        )}

        <form className="jb-m-auth-card__form" onSubmit={(ev) => void handleSubmit(ev)}>
          <label className="jb-m-auth-card__label" htmlFor="jb-m-token-input">
            访问令牌（Bearer Token）
          </label>
          <antd.Input.Password
            id="jb-m-token-input"
            size="large"
            autoComplete="current-password"
            placeholder="粘贴 server.token 访问令牌"
            value={tokenInput}
            onChange={(ev) => {
              if (authError.length > 0) {
                clearAuthError();
              }
              setTokenInput(ev.target.value);
            }}
          />

          <div className="jb-m-auth-card__remember">
            <antd.Checkbox
              checked={rememberLogin}
              onChange={(ev) => setRememberLogin(ev.target.checked)}
            >
              记住登录（在当前设备持久化令牌）
            </antd.Checkbox>
          </div>

          <antd.Button
            type="primary"
            htmlType="submit"
            size="large"
            block
            loading={authSubmitting}
            icon={<antdIcons.LoginOutlined />}
            className="jb-m-auth-card__submit"
          >
            验证并进入
          </antd.Button>
        </form>

        <div className="jb-m-auth-card__hint">
          本机回环（127.0.0.1）访问无需令牌；任何接口返回 401 时将自动退回本门禁。
        </div>
      </section>
    </main>
  );
}
