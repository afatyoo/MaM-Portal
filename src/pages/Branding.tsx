import React, { useCallback, useEffect, useState } from 'react';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Form,
  Input,
  Popconfirm,
  Radio,
  Row,
  Select,
  Slider,
  Space,
  Spin,
  Typography,
  Upload,
} from 'antd';
import { DeleteOutlined, ExportOutlined, UndoOutlined, UploadOutlined } from '@ant-design/icons';
import api from '@/api/axios';
import type { BrandingAssetKind, BrandingSettings, BrandingState } from '@/types/admin';

const { Title, Text } = Typography;

const ASSETS: { kind: BrandingAssetKind; label: string; hint: string }[] = [
  { kind: 'logo', label: 'Logo', hint: 'Shown above the heading instead of the text logo.' },
  { kind: 'favicon', label: 'Favicon', hint: 'Browser tab icon.' },
  { kind: 'background', label: 'Background image', hint: 'Covers the whole page behind the login card.' },
];

const HEX = /^#[0-9a-fA-F]{6}$/;

const readAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Cannot read the file'));
    reader.readAsDataURL(file);
  });

const ColorField: React.FC<{ value: string; onChange: (v: string) => void }> = ({ value, onChange }) => (
  <Space.Compact style={{ width: '100%' }}>
    <input
      type="color"
      aria-label="Pick a colour"
      value={HEX.test(value) ? value : '#000000'}
      onChange={(e) => onChange(e.target.value)}
      style={{ width: 44, height: 32, padding: 2, border: '1px solid #d9d9d9', borderRadius: '6px 0 0 6px', background: '#fff' }}
    />
    <Input value={value} onChange={(e) => onChange(e.target.value)} maxLength={7} status={HEX.test(value) ? undefined : 'error'} style={{ fontFamily: 'monospace' }} />
  </Space.Compact>
);

const Branding: React.FC = () => {
  const { message } = AntApp.useApp();
  const [state, setState] = useState<BrandingState | null>(null);
  const [draft, setDraft] = useState<BrandingSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string>('');
  // '' = the default look; otherwise a [MaMHost_*] branding profile.
  const [profile, setProfile] = useState('');
  const [profiles, setProfiles] = useState<string[]>([]);
  const q = profile ? `?profile=${encodeURIComponent(profile)}` : '';

  useEffect(() => {
    api.get<{ profiles: string[] }>('/api/admin/hosts').then((r) => setProfiles(r.data.profiles || [])).catch(() => setProfiles([]));
  }, []);

  const apply = (s: BrandingState) => {
    setState(s);
    setDraft(s.settings);
  };

  const load = useCallback(async () => {
    try {
      const res = await api.get<BrandingState>(`/api/admin/branding${q}`);
      apply(res.data);
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Failed to load');
    }
  }, [message, q]);

  useEffect(() => {
    load();
  }, [load]);

  if (!state || !draft) return <Spin style={{ display: 'block', marginTop: 80 }} />;

  const set = <K extends keyof BrandingSettings>(key: K, value: BrandingSettings[K]) => setDraft({ ...draft, [key]: value });
  const dirty = JSON.stringify(draft) !== JSON.stringify(state.settings);
  const colorsOk = HEX.test(draft.primaryFrom) && HEX.test(draft.primaryTo) && (draft.backgroundColor === '' || HEX.test(draft.backgroundColor));
  const linkOk = !draft.linkUrl || /^(https?:\/\/\S+|\/(?!\/)\S*)$/i.test(draft.linkUrl);

  const save = async () => {
    setSaving(true);
    try {
      const res = await api.put<BrandingState>(`/api/admin/branding${q}`, draft);
      apply(res.data);
      message.success('Saved. Reload the login page to see it.');
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const upload = async (kind: BrandingAssetKind, file: File) => {
    setBusy(kind);
    try {
      const data = await readAsDataUrl(file);
      const res = await api.post<BrandingState>(`/api/admin/branding/assets/${kind}${q}`, { data });
      // Keep unsaved text edits; only the images came back changed.
      setState(res.data);
      message.success('Image updated');
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setBusy('');
    }
  };

  const removeAsset = async (kind: BrandingAssetKind) => {
    setBusy(kind);
    try {
      const res = await api.delete<BrandingState>(`/api/admin/branding/assets/${kind}${q}`);
      setState(res.data);
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Failed to remove');
    } finally {
      setBusy('');
    }
  };

  const reset = async () => {
    try {
      const res = await api.post<BrandingState>(`/api/admin/branding/reset${q}`);
      apply(res.data);
      message.success('Back to the default look');
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Failed to reset');
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <div>
          <Title level={4} style={{ margin: 0 }}>Branding</Title>
          <Text type="secondary">Customize the web login page. The admin panel keeps its own look.</Text>
        </div>
        <Space>
          {profiles.length > 0 && (
            <Select
              value={profile}
              onChange={(v) => { setState(null); setDraft(null); setProfile(v); }}
              style={{ minWidth: 200 }}
              options={[{ value: '', label: 'Default (all other hostnames)' }, ...profiles.map((p) => ({ value: p, label: `Profile: ${p}` }))]}
            />
          )}
          {!profile && <Button icon={<ExportOutlined />} href="/" target="_blank">Open login page</Button>}
          <Popconfirm title="Reset the login page to the default look?" description="Texts, colours and all images are removed." okText="Reset" okButtonProps={{ danger: true }} onConfirm={reset}>
            <Button icon={<UndoOutlined />} danger>Reset</Button>
          </Popconfirm>
        </Space>
      </div>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={14}>
          <Card title="Text and colours" style={{ marginBottom: 16 }}>
            <Form layout="vertical">
              <Form.Item label="Card position" extra="On narrow screens the card is always centered.">
                <Radio.Group value={draft.layout} onChange={(e) => set('layout', e.target.value)}>
                  <Radio.Button value="left">Left</Radio.Button>
                  <Radio.Button value="center">Center</Radio.Button>
                  <Radio.Button value="right">Right</Radio.Button>
                </Radio.Group>
              </Form.Item>
              <Row gutter={16}>
                <Col span={12}>
                  <Form.Item label="Page background colour" extra="Empty keeps the animated default.">
                    <Space.Compact style={{ width: '100%' }}>
                      <Input value={draft.backgroundColor} placeholder="#rrggbb" onChange={(e) => set('backgroundColor', e.target.value)} maxLength={7} status={draft.backgroundColor === '' || HEX.test(draft.backgroundColor) ? undefined : 'error'} style={{ fontFamily: 'monospace' }} />
                      <Button onClick={() => set('backgroundColor', '')} disabled={draft.backgroundColor === ''}>Clear</Button>
                    </Space.Compact>
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item label={`Background image overlay: ${draft.backgroundOverlay}%`} extra="Lower shows the image more clearly.">
                    <Slider min={0} max={80} value={draft.backgroundOverlay} onChange={(v) => set('backgroundOverlay', v)} />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={16}>
                <Col span={10}>
                  <Form.Item label="Link text" extra="Under the form. Leave empty for no link.">
                    <Input value={draft.linkText} maxLength={40} onChange={(e) => set('linkText', e.target.value)} />
                  </Form.Item>
                </Col>
                <Col span={14}>
                  <Form.Item label="Link address" extra="https://… or a path like /help" validateStatus={linkOk ? undefined : 'error'} help={linkOk ? undefined : 'Use an http(s) address or a path that starts with /'}>
                    <Input value={draft.linkUrl} maxLength={300} onChange={(e) => set('linkUrl', e.target.value)} />
                  </Form.Item>
                </Col>
              </Row>
              <Form.Item label="Browser tab title" extra="Up to 80 characters.">
                <Input value={draft.title} maxLength={80} onChange={(e) => set('title', e.target.value)} />
              </Form.Item>
              <Form.Item label="Heading">
                <Input value={draft.heading} maxLength={80} onChange={(e) => set('heading', e.target.value)} />
              </Form.Item>
              <Form.Item label="Subtitle" extra="Leave empty to hide it.">
                <Input value={draft.subtitle} maxLength={200} onChange={(e) => set('subtitle', e.target.value)} />
              </Form.Item>
              <Row gutter={16}>
                <Col span={8}>
                  <Form.Item label="Text logo" extra="Used when there is no logo image.">
                    <Input value={draft.logoText} maxLength={4} onChange={(e) => set('logoText', e.target.value)} />
                  </Form.Item>
                </Col>
                <Col span={16}>
                  <Form.Item label="Footer text" extra="Bottom right of the card. Leave empty to hide it.">
                    <Input value={draft.footerText} maxLength={120} onChange={(e) => set('footerText', e.target.value)} />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={16}>
                <Col span={12}>
                  <Form.Item label="Button colour, start">
                    <ColorField value={draft.primaryFrom} onChange={(v) => set('primaryFrom', v)} />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item label="Button colour, end">
                    <ColorField value={draft.primaryTo} onChange={(v) => set('primaryTo', v)} />
                  </Form.Item>
                </Col>
              </Row>
              <Form.Item label="Default theme" extra="Visitors can still switch; their choice is remembered in their browser.">
                <Radio.Group value={draft.defaultTheme} onChange={(e) => set('defaultTheme', e.target.value)}>
                  <Radio.Button value="dark">Dark</Radio.Button>
                  <Radio.Button value="light">Light</Radio.Button>
                </Radio.Group>
              </Form.Item>
              <div
                aria-hidden
                style={{
                  height: 36,
                  borderRadius: 8,
                  marginBottom: 16,
                  background: colorsOk ? `linear-gradient(135deg, ${draft.primaryFrom}, ${draft.primaryTo})` : '#f5f5f5',
                }}
              />
              <Space>
                <Button type="primary" onClick={save} loading={saving} disabled={!dirty || !colorsOk || !linkOk}>Save</Button>
                <Button onClick={() => setDraft(state.settings)} disabled={!dirty}>Discard changes</Button>
              </Space>
            </Form>
          </Card>
        </Col>

        <Col xs={24} lg={10}>
          <Card title="Images">
            <Space direction="vertical" size="large" style={{ width: '100%' }}>
              {ASSETS.map(({ kind, label, hint }) => {
                const asset = state.assets[kind];
                const limit = state.limits[kind];
                return (
                  <div key={kind}>
                    <Text strong>{label}</Text>
                    <div><Text type="secondary" style={{ fontSize: 12 }}>{hint}</Text></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 }}>
                      <div style={{ width: 72, height: 72, border: '1px dashed #d9d9d9', borderRadius: 8, display: 'grid', placeItems: 'center', background: '#fafafa', overflow: 'hidden' }}>
                        {asset ? <img src={asset.url} alt={label} style={{ maxWidth: '100%', maxHeight: '100%' }} /> : <Text type="secondary" style={{ fontSize: 11 }}>none</Text>}
                      </div>
                      <Space direction="vertical" size={4}>
                        <Space>
                          <Upload
                            showUploadList={false}
                            accept={limit.types.map((t) => `.${t}`).join(',')}
                            beforeUpload={(file) => { upload(kind, file as File); return false; }}
                          >
                            <Button size="small" icon={<UploadOutlined />} loading={busy === kind}>{asset ? 'Replace' : 'Upload'}</Button>
                          </Upload>
                          {asset && <Button size="small" danger icon={<DeleteOutlined />} onClick={() => removeAsset(kind)} disabled={busy === kind}>Remove</Button>}
                        </Space>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {limit.types.map((t) => t.toUpperCase()).join(', ')}, up to {limit.max_kb} KB
                        </Text>
                      </Space>
                    </div>
                  </div>
                );
              })}
              <Text type="secondary" style={{ fontSize: 12 }}>SVG is not accepted because it can carry scripts.</Text>
            </Space>
          </Card>
        </Col>
      </Row>
    </div>
  );
};

export default Branding;
