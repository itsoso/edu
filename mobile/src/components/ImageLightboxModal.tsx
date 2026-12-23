import React from 'react'
import {
  Image,
  ImageSourcePropType,
  Modal,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from 'react-native'

type Props = {
  visible: boolean
  source?: ImageSourcePropType
  title?: string
  subtitle?: string
  onClose: () => void
}

/**
 * 沉浸式暗色原图查看器 — 用于放大核对几何图形、草稿字迹或错题原图，关闭时零渲染开销.
 */
const ImageLightboxModal = React.memo(function ImageLightboxModal({
  visible,
  source,
  title,
  subtitle,
  onClose,
}: Props) {
  if (!visible || !source) return null

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <SafeAreaView style={styles.backdrop}>
        <View style={styles.topBar}>
          <View style={{ flex: 1, gap: 2 }}>
            {title ? <Text style={styles.title}>{title}</Text> : null}
            {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
          </View>
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={styles.closeText}>✕ 关闭</Text>
          </Pressable>
        </View>

        <Pressable style={styles.imageStage} onPress={onClose}>
          <Image source={source} style={styles.fullImg} resizeMode="contain" />
        </Pressable>

        <Text style={styles.footerTip}>轻点任意空白处返回</Text>
      </SafeAreaView>
    </Modal>
  )
})

export default ImageLightboxModal

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(5, 14, 12, 0.94)',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(60, 116, 101, 0.35)',
  },
  title: {
    color: '#f3f7f2',
    fontSize: 16,
    fontWeight: '700',
  },
  subtitle: {
    color: '#93b9a9',
    fontSize: 12,
  },
  closeBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#37685b',
    backgroundColor: '#14322b',
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  closeText: {
    color: '#e6f5ed',
    fontSize: 13,
    fontWeight: '700',
  },
  imageStage: {
    flex: 1,
    padding: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullImg: {
    width: '100%',
    height: '100%',
  },
  footerTip: {
    color: '#7da394',
    fontSize: 12,
    textAlign: 'center',
    paddingBottom: 14,
  },
  pressed: {
    opacity: 0.72,
    transform: [{ scale: 0.97 }],
  },
})
