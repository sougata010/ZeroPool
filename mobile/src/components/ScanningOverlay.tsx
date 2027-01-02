import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Modal, StyleSheet, Text, View } from 'react-native';

const STAGES = [
  'Reading folder structure…',
  'Sampling file entropy & headers…',
  'Clustering similar files via SimHash…',
  'Deduplicating shared bytes into Union Pool…',
  'Updating delta-encoded Page Table…',
];

interface Props {
  visible: boolean;
  title?: string;
}

export const ScanningOverlay: React.FC<Props> = ({ visible, title = 'Analyzing Files' }) => {
  const pulse = useRef(new Animated.Value(0.92)).current;
  const sweep = useRef(new Animated.Value(0)).current;
  const [stageIdx, setStageIdx] = useState(0);

  useEffect(() => {
    if (!visible) return;
    setStageIdx(0);

    const pulseAnim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1.08,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0.92,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );

    const sweepAnim = Animated.loop(
      Animated.timing(sweep, {
        toValue: 1,
        duration: 1300,
        easing: Easing.linear,
        useNativeDriver: true,
      })
    );

    pulseAnim.start();
    sweepAnim.start();
    const timer = setInterval(() => {
      setStageIdx((prev) => (prev + 1) % STAGES.length);
    }, 1100);

    return () => {
      pulseAnim.stop();
      sweepAnim.stop();
      clearInterval(timer);
    };
  }, [visible, pulse, sweep]);

  const barTranslate = sweep.interpolate({
    inputRange: [0, 1],
    outputRange: [-120, 220],
  });

  return (
    <Modal visible={visible} transparent animationType="fade">
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Animated.View style={[styles.ring, { transform: [{ scale: pulse }] }]}>
            <View style={styles.coreDot} />
          </Animated.View>
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.stage}>{STAGES[stageIdx]}</Text>
          <View style={styles.track}>
            <Animated.View style={[styles.bar, { transform: [{ translateX: barTranslate }] }]} />
          </View>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 320,
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 26,
    alignItems: 'center',
    elevation: 8,
  },
  ring: {
    width: 64,
    height: 64,
    borderRadius: 32,
    borderWidth: 3,
    borderColor: '#1A73E8',
    backgroundColor: '#E8F0FE',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 16,
  },
  coreDot: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#1A73E8',
  },
  title: {
    color: '#1F2937',
    fontSize: 17,
    fontWeight: '700',
    marginBottom: 6,
  },
  stage: {
    color: '#5F6368',
    fontSize: 13,
    textAlign: 'center',
    marginBottom: 18,
  },
  track: {
    width: 210,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#E8F0FE',
    overflow: 'hidden',
  },
  bar: {
    width: 100,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#1A73E8',
  },
});
