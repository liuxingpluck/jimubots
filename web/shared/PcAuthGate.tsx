/**
 * 积木 AI PC 端公网 Bearer 访问令牌鉴权门禁组件（PcAuthGate）：
 * 1. 启动探测 ./api/auth/me：本机回环（127.0.0.1）或已持有有效令牌时零打扰直通；
 * 2. 公网反代（如 /s8/）返回 401 时展示高对比度令牌输入登录门禁卡片，支持「记住登录」与即时错误反馈；
 * 3. 验证通过后立即回调加载全站数据并进入主界面，任意请求 401 时自动退回本门禁；
 * 4. 挂载方：web/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as uiStore from '../stores/UiStore.ts';

/** PC 端公网令牌鉴权门禁组件属性契约。 */
export interface PcAuthGateProps {
  /** 鉴权验证通过后立即初始化拉取全站数据回调。 */
  readonly onAuthenticated: () => void;
}

/**
 * 渲染 PC 端鉴权探测过渡页与公网 Bearer 访问令牌登录门禁卡片。
 * 挂载方：web/App.tsx。
 * @param props 验证通过后的初始化回调属性。
 * @returns 登录门禁或校验加载页 JSX 元素。
 */
export function PcAuthGate(props: PcAuthGateProps): react.JSX.Element {
  const [tokenInput, setTokenInput] = react.useState<string>('');
  const [rememberLogin, setRememberLogin] = react.useState<boolean>(true);

  const authState = uiStore.useUiStore((state) => state.authState);
  const authSubmitting = uiStore.useUiStore((state) => state.authSubmitting);
  const authError = uiStore.useUiStore((state) => state.authError);
  const clearAuthError = uiStore.useUiStore((state) => state.clearAuthError);
  const loginWithToken = uiStore.useUiStore((state) => state.loginWithToken);

  const handleSubmit = async (ev: react.FormEvent): Promise<void> => {
    ev.preventDefault();
    try {
      const ok = await loginWithToken({
        token: tokenInput,
        remember: rememberLogin,
      });
      if (ok) {
        setTokenInput('');
        props.onAuthenticated();
      }
    } catch (err: unknown) {
      void err;
      errorUtils.extractErrorMessage({ err });
    }
  };

  if (authState === 'checking') {
    return (
      <main className="jb-auth-shell" aria-label="正在校验访问权限">
        <div className="jb-auth-card jb-auth-card--checking">
          <div className="jb-auth-card__logo" aria-hidden="true">
            积
          </div>
          <h1 className="jb-auth-card__title">积木 AI</h1>
          <div className="jb-auth-card__checking-row">
            <antd.Spin size="small" />
            <span>正在校验安全访问权限…</span>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="jb-auth-shell" aria-label="公网安全令牌登录">
      <section className="jb-auth-card">
        <div className="jb-auth-card__head">
          <div className="jb-auth-card__logo" aria-hidden="true">
            <antdIcons.SafetyCertificateOutlined />
          </div>
          <div>
            <h1 className="jb-auth-card__title">积木 AI 控制台</h1>
            <p className="jb-auth-card__subtitle">
              当前通过公网或非本机回环地址访问，请输入 config.yaml 中配置的 server.token 解锁工作台。
            </p>
          </div>
        </div>

        {authError.length > 0 && (
          <antd.Alert
            type="error"
            showIcon
            message={authError}
            className="jb-auth-card__alert"
          />
        )}

        <form className="jb-auth-card__form" onSubmit={(ev) => void handleSubmit(ev)}>
          <label className="jb-auth-card__label" htmlFor="jb-pc-token-input">
            访问令牌（Bearer Token）
          </label>
          <antd.Input.Password
            id="jb-pc-token-input"
            size="large"
            autoFocus
            autoComplete="current-password"
            placeholder="输入或粘贴 server.token 访问令牌…"
            value={tokenInput}
            onChange={(ev) => {
              if (authError.length > 0) {
                clearAuthError();
              }
              setTokenInput(ev.target.value);
            }}
          />

          <div className="jb-auth-card__remember">
            <antd.Checkbox
              checked={rememberLogin}
              onChange={(ev) => setRememberLogin(ev.target.checked)}
            >
              记住登录（在当前浏览器持久保留访问令牌）
            </antd.Checkbox>
          </div>

          <antd.Button
            type="primary"
            htmlType="submit"
            size="large"
            block
            loading={authSubmitting}
            icon={<antdIcons.LoginOutlined />}
            className="jb-auth-card__submit"
          >
            验证并进入
          </antd.Button>
        </form>

        <div className="jb-auth-card__hint">
          本机回环（127.0.0.1）访问无需输入令牌；填完提交即刻解锁，任意接口返回 401 时自动回到本门禁。
        </div>
      </section>
    </main>
  );
}
