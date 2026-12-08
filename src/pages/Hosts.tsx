import React, { useCallback, useEffect, useState } from 'react';
import { App as AntApp, Button, Card, Popconfirm, Space, Spin, Table, Tag, Typography } from 'antd';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import HostFormModal from '@/components/HostFormModal';
import api from '@/api/axios';
import type { CertInfo, HostsState, HostEntry } from '@/types/admin';

const { Title, Text, Paragraph } = Typography;

function CertCell({ file, cert }: { file: string; cert: CertInfo | null }) {
  if (!file) return <Text type="secondary">Default certificate</Text>;
  if (!cert || cert.error) return <Tag color="red">Not readable{cert?.error ? `: ${cert.error}` : ''}</Tag>;
  const color = cert.daysLeft === null ? 'default' : cert.daysLeft < 0 ? 'red' : cert.daysLeft < 21 ? 'orange' : 'green';
  return (
    <Space direction="vertical" size={2}>
      <Text code style={{ fontSize: 12 }}>{file}</Text>
      <Space size={4} wrap>
        <Tag color={color}>{cert.daysLeft !== null && cert.daysLeft < 0 ? 'Expired' : `${cert.daysLeft} days left`}</Tag>
        <Text type="secondary" style={{ fontSize: 12 }}>until {new Date(cert.validTo).toLocaleDateString()}</Text>
      </Space>
      {cert.names.length > 0 && <Text type="secondary" style={{ fontSize: 12 }}>Names: {cert.names.join(', ')}</Text>}
    </Space>
  );
}

const Hosts: React.FC = () => {
  const { message } = AntApp.useApp();
  const [data, setData] = useState<HostsState | null>(null);
  const [editing, setEditing] = useState<HostEntry | null>(null);
  const [formOpen, setFormOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.get<HostsState>('/api/admin/hosts');
      setData(res.data);
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Failed to load');
    }
  }, [message]);

  useEffect(() => { load(); }, [load]);

  if (!data) return <Spin style={{ display: 'block', marginTop: 80 }} />;

  const openForm = (h: HostEntry | null) => { setEditing(h); setFormOpen(true); };
  const remove = async (h: HostEntry) => {
    try {
      await api.delete(`/api/admin/hosts/${encodeURIComponent(h.key)}`);
      message.success(`${h.key} deleted`);
      load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : 'Failed to delete');
    }
  };

  const columns = [
    { title: 'Section', dataIndex: 'key', key: 'key', render: (v: string) => <Text code>{v}</Text> },
    { title: 'Hostnames', dataIndex: 'names', key: 'names', render: (v: string[]) => <Space size={4} wrap>{v.map((n) => <Tag key={n}>{n}</Tag>)}</Space> },
    { title: 'Certificate', key: 'cert', render: (_: unknown, h: HostEntry) => <CertCell file={h.tls_cert_file} cert={h.cert} /> },
    { title: 'Branding', dataIndex: 'branding', key: 'branding', render: (v: string) => (v ? <Tag color="blue">{v}</Tag> : <Text type="secondary">Default</Text>) },
    { title: 'Allowed domains', dataIndex: 'allowed_domains', key: 'allowed_domains', render: (v: string[]) => (v.length ? v.join(', ') : <Text type="secondary">Any</Text>) },
    {
      title: '', key: 'actions', width: 110, render: (_: unknown, h: HostEntry) => (
        <Space>
          <Button size="small" icon={<EditOutlined />} onClick={() => openForm(h)} aria-label={`Edit ${h.key}`} />
          <Popconfirm title={`Delete ${h.key}?`} description="Its names go back to the default certificate and branding. Uploaded certificate files are removed." okText="Delete" okButtonProps={{ danger: true }} onConfirm={() => remove(h)}>
            <Button size="small" danger icon={<DeleteOutlined />} aria-label={`Delete ${h.key}`} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <div>
          <Title level={4} style={{ margin: 0 }}>Hostnames</Title>
          <Text type="secondary">Names MaM answers on, each with its own certificate, branding and allowed domains.</Text>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load}>Refresh</Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => openForm(null)}>Add hostname</Button>
        </Space>
      </div>

      <Card title="Default certificate" style={{ marginBottom: 16 }}>
        <CertCell file={data.default.tls_cert_file} cert={data.default.cert} />
        <Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          Used for every name below that has no certificate of its own, and for clients that send no name (SNI).
        </Paragraph>
      </Card>

      <Card title="Hosts">
        <Table rowKey="key" columns={columns} dataSource={data.hosts} pagination={false}
          locale={{ emptyText: 'No hostnames yet: every name uses the default certificate and branding.' }} />
        <Paragraph type="secondary" style={{ marginTop: 12, marginBottom: 0 }}>
          Saved to <Text code>config.ini</Text> as <Text code>[MaMHost_&lt;name&gt;]</Text> sections and applied right away, without a restart.
          A certificate edited by hand in <Text code>config.ini</Text> needs a restart. Edit each profile's look on the Branding page.
        </Paragraph>
      </Card>
      <HostFormModal open={formOpen} host={editing} onClose={() => setFormOpen(false)} onSaved={() => { setFormOpen(false); load(); }} />
    </div>
  );
};

export default Hosts;
