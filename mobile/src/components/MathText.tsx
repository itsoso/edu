import React, { useMemo, useState } from 'react'
import { StyleSheet, Text, TextStyle, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { colors } from '../lib/theme'
import { buildMathHtml, splitMathSegments } from './mathHtml'

type Props = {
  text: string
  style?: TextStyle
  markdown?: boolean
}

function shallowEqualStyle(a?: TextStyle, b?: TextStyle): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const ka = Object.keys(a) as Array<keyof TextStyle>
  const kb = Object.keys(b) as Array<keyof TextStyle>
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (a[k] !== b[k]) return false
  }
  return true
}

const MathText = React.memo(
  function MathText({ text, style, markdown = false }: Props) {
  const hasMath = useMemo(() => splitMathSegments(text).some(s => s.isMath), [text])
  const fontSize = style?.fontSize || 14
  const color = (style?.color as string) || colors.slate800
  const source = useMemo(
    () => ({ html: buildMathHtml(text, fontSize, color, markdown) }),
    [text, fontSize, color, markdown],
  )
  const [height, setHeight] = useState(Math.max(24, fontSize * 1.75))

  if (!hasMath && !markdown) return <Text style={style}>{text}</Text>

  return (
    <View style={[styles.wrap, { height }]} pointerEvents="none">
      <WebView
        originWhitelist={['*']}
        source={source}
        scrollEnabled={false}
        bounces={false}
        style={styles.web}
        javaScriptEnabled
        onMessage={(event) => {
          const measured = Number(event.nativeEvent.data)
          if (Number.isFinite(measured) && measured > 0) {
            setHeight(Math.ceil(measured))
          }
        }}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        androidLayerType="hardware"
      />
    </View>
  )
}, (prev, next) =>
  prev.text === next.text &&
  prev.markdown === next.markdown &&
  shallowEqualStyle(prev.style, next.style),
)

export default MathText

const styles = StyleSheet.create({
  wrap: { width: '100%', backgroundColor: 'transparent' },
  web: { flex: 1, backgroundColor: 'transparent' },
})
