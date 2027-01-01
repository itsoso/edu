import React, { useMemo, useState } from 'react'
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import type { AgentConversation } from '../../lib/api'

interface Props {
  visible: boolean
  conversations: AgentConversation[]
  activeConvId: number | null
  renamingId: number | null
  renameText: string
  onRenameTextChange: (text: string) => void
  onStartRename: (conv: AgentConversation) => void
  onCommitRename: (cid: number) => void
  onSelect: (cid: number) => void
  onDelete: (cid: number) => void
  onClose: () => void
}

export default function AgentHistoryModal({
  visible,
  conversations,
  activeConvId,
  renamingId,
  renameText,
  onRenameTextChange,
  onStartRename,
  onCommitRename,
  onSelect,
  onDelete,
  onClose,
}: Props) {
  const [search, setSearch] = useState('')

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return conversations
    return conversations.filter((c) => c.title.toLowerCase().includes(q))
  }, [conversations, search])

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
    >
      <View style={styles.modalBackdrop}>
        <View style={styles.modalSheet}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>历史对话</Text>
            <Pressable onPress={onClose}>
              <Text style={styles.modalClose}>关闭</Text>
            </Pressable>
          </View>
          {conversations.length > 4 && (
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="筛选历史对话…"
              placeholderTextColor="#94A3B8"
              style={styles.searchInput}
            />
          )}
          <ScrollView style={{ maxHeight: 380 }}>
            {filtered.length === 0 ? (
              <Text style={styles.modalEmpty}>
                {conversations.length === 0 ? '暂无历史对话' : '没有匹配的对话'}
              </Text>
            ) : (
              filtered.map((c) => (
                <View key={c.id} style={styles.convRow}>
                  {renamingId === c.id ? (
                    <View style={styles.renameRow}>
                      <TextInput
                        autoFocus
                        value={renameText}
                        onChangeText={onRenameTextChange}
                        onSubmitEditing={() => onCommitRename(c.id)}
                        style={styles.renameInput}
                        maxLength={40}
                      />
                      <Pressable onPress={() => onCommitRename(c.id)} style={styles.renameSaveBtn}>
                        <Text style={styles.renameSaveText}>保存</Text>
                      </Pressable>
                    </View>
                  ) : (
                    <>
                      <Pressable onPress={() => onSelect(c.id)} style={styles.convMain}>
                        <Text
                          style={[
                            styles.convTitle,
                            activeConvId === c.id && { color: '#115738', fontWeight: '700' },
                          ]}
                          numberOfLines={1}
                        >
                          {c.title}
                        </Text>
                      </Pressable>
                      <Pressable onPress={() => onStartRename(c)} style={styles.convRename}>
                        <Text style={styles.convRenameText}>重命名</Text>
                      </Pressable>
                      <Pressable onPress={() => onDelete(c.id)} style={styles.convDel}>
                        <Text style={styles.convDelText}>删除</Text>
                      </Pressable>
                    </>
                  )}
                </View>
              ))
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15,23,42,0.35)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    paddingBottom: 32,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  modalTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  modalClose: { fontSize: 14, color: '#115738', fontWeight: '600' },
  searchInput: {
    backgroundColor: '#F7F6F2',
    borderColor: '#DDD7CB',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 7,
    fontSize: 13,
    color: '#0F172A',
    marginBottom: 10,
  },
  modalEmpty: { textAlign: 'center', color: '#94A3B8', paddingVertical: 24, fontSize: 13 },
  convRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    paddingVertical: 11,
  },
  convMain: { flex: 1, paddingRight: 10 },
  convTitle: { fontSize: 14, color: '#334155' },
  convRename: { paddingHorizontal: 8, paddingVertical: 4 },
  convRenameText: { fontSize: 12, color: '#115738', fontWeight: '600' },
  convDel: { paddingHorizontal: 8, paddingVertical: 4 },
  convDelText: { fontSize: 12, color: '#DC2626' },
  renameRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  renameInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#115738',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 13,
    color: '#0F172A',
  },
  renameSaveBtn: {
    backgroundColor: '#115738',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  renameSaveText: { fontSize: 12, fontWeight: '700', color: '#FFFFFF' },
})
