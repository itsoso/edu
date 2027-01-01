import React, { Component, type ErrorInfo, type ReactNode } from 'react'
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native'
import { colors } from '../lib/theme'
import { recordMobileErrorBreadcrumb } from '../lib/devFeedbackContext'

interface Props {
  children: ReactNode
  onReset?: () => void
}

interface State {
  error: Error | null
  resetKey: number
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = {
    error: null,
    resetKey: 0,
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[EduMobile ErrorBoundary]', error, info.componentStack)
    recordMobileErrorBreadcrumb({
      name: error?.name || 'RNError',
      message: error?.message || String(error || 'Unknown render error'),
      code: 'rn_error_boundary',
    })
  }

  handleReset = () => {
    this.props.onReset?.()
    this.setState((prev) => ({ error: null, resetKey: prev.resetKey + 1 }))
  }

  render() {
    const { error, resetKey } = this.state
    if (!error) {
      return <React.Fragment key={resetKey}>{this.props.children}</React.Fragment>
    }

    return (
      <View style={styles.root} testID="error-boundary-fallback">
        <View style={styles.card}>
          <Text style={styles.icon}>🛡️</Text>
          <Text style={styles.title}>页面出了点小状况</Text>
          <Text style={styles.subtitle}>
            已拦截本次界面异常，你的学习数据不会丢失。点击下方按钮即可重新加载页面。
          </Text>
          {error.message ? (
            <View style={styles.detailBox}>
              <Text style={styles.detailText} numberOfLines={3}>
                {error.message}
              </Text>
            </View>
          ) : null}
          <TouchableOpacity
            style={styles.button}
            accessibilityRole="button"
            onPress={this.handleReset}
            activeOpacity={0.85}
          >
            <Text style={styles.buttonText}>重新加载页面</Text>
          </TouchableOpacity>
        </View>
      </View>
    )
  }
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#fff',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.divider,
    padding: 24,
    alignItems: 'center',
  },
  icon: {
    fontSize: 32,
    marginBottom: 12,
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.slate900,
    marginBottom: 8,
    textAlign: 'center',
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.slate600,
    textAlign: 'center',
    marginBottom: 16,
  },
  detailBox: {
    width: '100%',
    backgroundColor: colors.bg,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.divider,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 18,
  },
  detailText: {
    fontSize: 12,
    color: colors.slate500,
  },
  button: {
    backgroundColor: colors.brand,
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 24,
    minWidth: 160,
    alignItems: 'center',
  },
  buttonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
})
