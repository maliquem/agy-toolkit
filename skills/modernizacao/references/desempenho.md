# Desempenho e memória (B3, B4, B6)

Medir primeiro, mexer depois. Perguntar antes se a pessoa está usando o PC: janela visível e máquina livre são necessárias.

## 1. Medir

1. Máquina livre: outros programas abaixo de 15% de processador. Senão, não medir; "indício" não vira "sim".
2. Cena fixa por save, mesmo roteiro, janela visível, 10 quadros de aquecimento, 60 segundos.
3. Pares alternados, A sem o recurso e B com: A B A B A B.
4. Três cenas: mapa cheio, batalha com efeito, troca de área.
5. Quadros: PresentMon (MIT) em CSV; `python scripts/ritmo.py --pares A1.csv B1.csv A2.csv B2.csv A3.csv B3.csv`. Dentro do ruído não é ganho nem perda.
6. GPU: consulta de tempo da placa (`timestamp` + `disjoint`). Guardar **de onde veio** o número: um programa trocava calado o tempo da placa pelo do processador quando a consulta falhava, e o teste de meta passava.
7. Processador: tempo da thread por turno.

Anotar em tabela: data, build, placa, resolução, recurso, ms, fonte.

## 2. Metas (sugestão; ajustar com a pessoa)

| Item | Meta |
|---|---|
| todos os efeitos em 4K | até 1,5 ms de GPU numa placa média atual |
| recurso desligado | 0: fora do caminho e sem memória presa |
| maior engasgo ligado ao mod | menor que um quadro do monitor |
| parado no menu | bem abaixo de um núcleo |
| memória em 30 min | volta ao valor inicial |

## 3. O que costuma pesar

- Shader compilado na primeira troca: 150 a 250 ms. Compilar ao abrir.
- Texto ou interface ampliada refeita a cada quadro: 8 a 25 ms. Guardar até mudar.
- Leitura da tela na thread do jogo: 57 ms. Copiar e ler em outra.
- Espera de arquivo em série na troca de mapa: quatro prazos de 400 ms parando 1,6 s. Um prazo só, dividido.
- Espera ativa: ~6% de um núcleo. Dormir até perto e girar o resto.
- Bloco de estado completo do D3D9 no meio do quadro. Guardar só o que muda.
- Textura dinâmica grande: 300 MB a mais num projeto. Textura comum com atualização do que mudou.
- Composição repetida por quadro com nada mudado: uma vez por turno.
- Arquivo grande regravado a cada item: 21 minutos em vez de segundos. Montar tudo e gravar uma vez.

## 4. Memória em 32 bits

2 GB de endereços; a marca de endereço grande dá 4 GB (mexe no executável: só se o jogo não é protegido e com a pessoa sabendo). Medir pico e maior bloco livre, em 4K, com tudo ligado, no maior mapa. Folga de 500 MB.

## 5. Recuo automático

Recurso que não cabe no tempo cai um nível e tenta de novo depois; um quadro lento não desliga para sempre. Dizer no menu quando caiu.
