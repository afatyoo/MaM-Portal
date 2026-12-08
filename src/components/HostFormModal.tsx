import React, { useEffect, useState } from 'react';
import { App as AntApp, Alert, Button, Checkbox, Form, Input, Modal, Select, Space, Typography, Upload } from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import api from '@/api/axios';
import type { HostEntry } from '@/types/admin';

const { Text } = Typography;

interface Props {
  open: boolean;
  host: HostEntry | null; // null = new host
  onClose: () => void;
  onSaved: () => void;
}

interface FormValues {
  id: string;
  hostnames: string[];
  branding: string;
  allowed_domains: string[];
  cert_pem: string;
  key_pem: string;
  remove_cert: boolean;
}

const readText = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || ''));
  r.onerror = () => reject(new Error('Could not read the file'));
  r.readAsText(file);
});

/** A PEM text area with a "load from file" button. */
function PemField({ name, label, placeholder, form }: { name: 'cert_pem' | 'key_pem'; label: string; placeholder: string; form: ReturnType<typeof Form.useForm<FormValues>>[0] }) {
  return (
    <Form.Item label={label} style={{ marginBottom: 12 }}>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Upload accept=".pem,.crt,.cer,.key,.txt" showUploadList={false} beforeUpload={(f) => { readText(f).then((t) => form.setFieldValue(name, t)); return false; }}>
          <Button size="small" icon={<UploadOutlined />}>Load from file</Button>
        </Upload>
        <Form.Item name={name} noStyle>
          <Input.TextArea rows={4} placeholder={placeholder} spellCheck={false} style={{ fontFamily: 'monospace', fontSize: 12 }} />
        </Form.Item>
      </Space>
    </Form.Item>
  );
}

const HostFormModal: React.FC<Props> = ({ open, host, onClose, onSaved }) => {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<FormValues>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const removeCert = Form.useWatch('remove_cert', form);
  const creating = !host;

  useEffect(() => {
    if (!open) return;
    setError('');
    form.resetFields();
    form.setFieldsValue({
      id: '',
      hostnames: host?.names || [],
      branding: host?.branding || '',
      allowed_domains: host?.allowed_domains || [],
      cert_pem: '',
      key_pem: '',
      remove_cert: false,
    });
  }, [open, host, form]);

  const submit = async () => {
    const v = await form.validateFields();
    setSaving(true);
    setError('');
    try {
      const body = {
        hostnames: v.hostnames,
        branding: v.branding || '',
        allowed_domains: v.allowed_domains || [],
        cert_pem: v.remove_cert ? '' : v.cert_pem || '',
        key_pem: v.remove_cert ? '' : v.key_pem || '',
        remove_cert: !!v.remove_cert,
      };
      if (creating) await api.post('/api/admin/hosts', { id: v.id, ...body });
      else await api.put(`/api/admin/hosts/${encodeURIComponent(host.key)}`, body);
      message.success(creating ? 'Host added' : 'Host saved');
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={creating ? 'Add hostname' : `Edit ${host?.key}`}
      onCancel={onClose}
      onOk={submit}
      okText="Save"
      confirmLoading={saving}
      width={640}
      destroyOnClose
    >
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" requiredMark="optional">
        {creating && (
          <Form.Item name="id" label="Name" extra="Used for the config section (MaMHost_<name>) and the certificate file names."
            rules={[{ required: true, message: 'Enter a name' }, { pattern: /^[a-z0-9][a-z0-9_-]{0,31}$/, message: 'a-z, 0-9, _ and - only' }]}>
            <Input placeholder="customer-a" />
          </Form.Item>
        )}
        <Form.Item name="hostnames" label="Hostnames" extra="Press Enter after each name. *.example.com matches one label."
          rules={[{ required: true, type: 'array', min: 1, message: 'Add at least one hostname' }]}>
          <Select mode="tags" tokenSeparators={[',', ' ']} open={false} placeholder="mail.example.com" />
        </Form.Item>
        <Form.Item name="branding" label="Branding profile" extra="Empty = default look. Edit the profile on the Branding page after saving.">
          <Input placeholder="customer-a" />
        </Form.Item>
        <Form.Item name="allowed_domains" label="Allowed email domains" extra="Empty = any domain may log in through these names.">
          <Select mode="tags" tokenSeparators={[',', ' ']} open={false} placeholder="example.com" />
        </Form.Item>

        <Text strong>Certificate</Text>
        <div style={{ margin: '4px 0 12px' }}>
          <Text type="secondary">
            {host?.tls_cert_file
              ? `Current: ${host.tls_cert_file}. Leave the fields empty to keep it.`
              : 'None: these names use the default certificate. Paste a PEM certificate (with its chain) and key to add one.'}
          </Text>
        </div>
        {host?.tls_cert_file && (
          <Form.Item name="remove_cert" valuePropName="checked" style={{ marginBottom: 12 }}>
            <Checkbox>Remove this certificate (use the default one)</Checkbox>
          </Form.Item>
        )}
        {!removeCert && (
          <>
            <PemField form={form} name="cert_pem" label="Certificate (PEM)" placeholder="-----BEGIN CERTIFICATE-----" />
            <PemField form={form} name="key_pem" label="Private key (PEM)" placeholder="-----BEGIN PRIVATE KEY-----" />
            <Text type="secondary" style={{ fontSize: 12 }}>
              The key is stored on the server with mode 600 and is never sent back to the browser. It is applied without a restart.
            </Text>
          </>
        )}
      </Form>
    </Modal>
  );
};

export default HostFormModal;
